import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ProviderModel, ProviderModelCatalog, ProviderStatus } from "../shared/provider";
import { resolveOpenCodeExecutable } from "./opencode-executable";
import { ClientNotInstalledError } from "./client-not-installed";

const MAX_OUTPUT = 2 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 45_000;
const CATALOG_TTL_MS = 60_000;
const REQUIRED_VERSION = [2, 2, 3] as const;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

type CommandResult = { stdout: string; stderr: string; code: number | null };
export type OpenCodeSpawn = (executable: string, args: readonly string[], options: {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore" | "pipe", "pipe", "pipe"];
}) => ChildProcessWithoutNullStreams;

const spawnDefault: OpenCodeSpawn = (executable, args, options) => {
  const child = spawn(executable, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.end();
  return child;
};

function cleanEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.ROBLOX_STUDIO_AUTH_TOKEN;
  delete env.OPENCODE_CONFIG_CONTENT;
  delete env.OPENCODE_CONFIG;
  delete env.OPENCODE_CONFIG_DIR;
  delete env.OPENCODE_TUI_CONFIG;
  delete env.OPENCODE_PERMISSION;
  return env;
}

/** Permissions fail closed for built-in tools; only Roqer's authenticated MCP tools are exposed. */
export function openCodeRunConfig(server: { url: string; token: string }): string {
  return JSON.stringify({
    mcp: {
      servers: {
        roqer: {
          type: "remote",
          url: server.url,
          oauth: false,
          codemode: false,
          headers: { Authorization: `Bearer ${server.token}` },
        },
      },
    },
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "roqer_*", resource: "*", effect: "allow" },
    ],
    agents: {
      roqer: {
        description: "Use only Roqer's authenticated MCP tools for Roblox work.",
        mode: "primary",
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "roqer_*", resource: "*", effect: "allow" },
        ],
      },
    },
    policies: [
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "mcp.use", resource: "roqer", effect: "allow" },
      { action: "tool.use", resource: "*", effect: "deny" },
      { action: "tool.use", resource: "roqer_*:*", effect: "allow" },
      { action: "plugin.use", resource: "*", effect: "deny" },
      { action: "skill.use", resource: "*", effect: "deny" },
    ],
  });
}

export function parseOpenCodeVersion(output: string): string | null {
  const version = /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?(?:$|\s)/.exec(output.replace(ANSI, ""));
  return version === null ? null : `${version[1]}.${version[2]}.${version[3]}`;
}

function isSupportedOpenCodeVersion(version: string): boolean {
  const numbers = version.split(".").map(Number);
  for (let index = 0; index < REQUIRED_VERSION.length; index += 1) {
    if (numbers[index]! > REQUIRED_VERSION[index]!) return true;
    if (numbers[index]! < REQUIRED_VERSION[index]!) return false;
  }
  return true;
}

function readModelLines(stdout: string): ProviderModel[] {
  const result: ProviderModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.replace(ANSI, "").split(/\r?\n/)) {
    const line = rawLine.trim();
    // OpenCode's model catalog is printed as provider/model IDs. Ignore headings,
    // status messages, and other CLI output rather than inventing a model.
    const matches = line.match(/(?:^|\s)([A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127})(?=$|\s)/g) ?? [];
    for (const match of matches) {
      const id = match.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      result.push({
        id,
        displayName: id,
        defaultReasoningEffort: "none",
        supportedReasoningEfforts: [{ reasoningEffort: "none" }],
        runsOn: "OpenCode",
      });
      if (result.length >= 100) return result;
    }
  }
  return result;
}

function runCommand(
  executable: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; spawnProcess: OpenCodeSpawn; timeoutMs?: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = options.spawnProcess(executable, args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env ?? cleanEnvironment(process.env),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    let finished = false;
    const finish = (error?: Error, code: number | null = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr, code });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("OpenCode CLI did not respond in time."));
    }, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer | string) => { stdout = `${stdout}${chunk.toString()}`.slice(-MAX_OUTPUT); });
    child.stderr.on("data", (chunk: Buffer | string) => { stderr = `${stderr}${chunk.toString()}`.slice(-MAX_OUTPUT); });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => finish(undefined, code));
  });
}

export type OpenCodeClientOptions = {
  executable?: string;
  spawnProcess?: OpenCodeSpawn;
  now?: () => number;
  /** Injectable version answer for tests. */
  version?: string;
};

/** OpenCode owns model credentials and provider setup; Roqer contributes a per-run MCP bridge. */
export class OpenCodeClient {
  private readonly executable?: string;
  private readonly spawnProcess: OpenCodeSpawn;
  private readonly now: () => number;
  private readonly reportedVersion?: string;
  private versionRead: Promise<string | null> | null = null;
  private cachedCatalog: { at: number; catalog: ProviderModelCatalog } | null = null;

  constructor(options: OpenCodeClientOptions = {}) {
    this.executable = options.executable;
    this.spawnProcess = options.spawnProcess ?? spawnDefault;
    this.now = options.now ?? Date.now;
    this.reportedVersion = options.version;
  }

  async executablePath(): Promise<string> {
    return resolveOpenCodeExecutable({ ...(this.executable === undefined ? {} : { executable: this.executable }) });
  }

  private async requireSupportedVersion(executable: string): Promise<void> {
    this.versionRead ??= this.reportedVersion === undefined
      ? runCommand(executable, ["--version"], { spawnProcess: this.spawnProcess, timeoutMs: 15_000 })
        .then((result) => result.code === 0 ? parseOpenCodeVersion(`${result.stdout}\\n${result.stderr}`) : null)
        .catch(() => null)
      : Promise.resolve(this.reportedVersion);
    const version = await this.versionRead;
    if (version === null) throw new Error("Roqer could not read the OpenCode version; update OpenCode to 2.2.3 or later.");
    if (!isSupportedOpenCodeVersion(version)) throw new Error(`Roqer requires OpenCode 2.2.3 or later to enforce tool restrictions; found ${version}.`);
  }

  async listModels(): Promise<ProviderModelCatalog> {
    if (this.cachedCatalog && this.now() - this.cachedCatalog.at < CATALOG_TTL_MS) return this.cachedCatalog.catalog;
    const executable = await this.executablePath();
    await this.requireSupportedVersion(executable);
    const env = cleanEnvironment(process.env);
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    env.OPENCODE_PURE = "true";
    const result = await runCommand(executable, ["models"], { spawnProcess: this.spawnProcess, env });
    if (result.code !== 0) {
      const detail = result.stderr.trim().replace(/\s+/g, " ").slice(0, 240);
      throw new Error(detail ? `OpenCode could not list models: ${detail}` : `OpenCode could not list models (exit code ${String(result.code)}).`);
    }
    const models = readModelLines(result.stdout);
    const catalog: ProviderModelCatalog = {
      models,
      defaultModelId: null,
      ...(models.length === 0 ? { message: "OpenCode did not list a configured model. Connect a provider in OpenCode, then check again." } : {}),
    };
    this.cachedCatalog = { at: this.now(), catalog };
    return catalog;
  }

  async getStatus(forceRefresh = false): Promise<ProviderStatus> {
    try {
      await this.executablePath();
      if (forceRefresh) this.cachedCatalog = null;
      const catalog = await this.listModels();
      return catalog.models.length > 0
        ? {
          kind: "signed-in",
          message: `OpenCode is ready. Found ${catalog.models.length} configured model${catalog.models.length === 1 ? "" : "s"}. Provider accounts and credentials are managed by OpenCode.`,
        }
        : { kind: "signed-out", message: catalog.message ?? "Connect a model provider in OpenCode." };
    } catch (error) {
      if (error instanceof ClientNotInstalledError) return { kind: "not-installed", message: error.message };
      return { kind: "unavailable", message: error instanceof Error ? error.message : "OpenCode is unavailable." };
    }
  }

  /** Spawn one headless turn with a run-scoped MCP config and no OpenCode-managed side tools. */
  async launch(args: string[], options: { cwd: string; mcp: { url: string; token: string } }): Promise<ChildProcessWithoutNullStreams> {
    const executable = await this.executablePath();
    await this.requireSupportedVersion(executable);
    const runDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "roqer-opencode-run-"));
    const environment = cleanEnvironment(process.env);
    environment.OPENCODE_CONFIG_CONTENT = openCodeRunConfig(options.mcp);
    environment.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    environment.OPENCODE_PURE = "true";
    // OpenCode's per-run transcript belongs only to this child process. Roqer
    // is the durable conversation store; remove the model client DB on exit.
    environment.OPENCODE_DB = path.join(runDirectory, "session.sqlite");
    try {
      const child = this.spawnProcess(executable, args, {
        cwd: options.cwd,
        env: environment,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const cleanup = () => { void fs.rm(runDirectory, { recursive: true, force: true }).catch(() => undefined); };
      child.once("close", cleanup);
      child.once("error", cleanup);
      child.stdin.end();
      return child;
    } catch (error) {
      await fs.rm(runDirectory, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }
}

export { readModelLines as parseOpenCodeModels, cleanEnvironment as openCodeEnvironment, runCommand as runOpenCodeCommand };
