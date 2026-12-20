import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import path from "node:path";

import { OpenCodeClient, openCodeEnvironment, openCodeRunConfig, parseOpenCodeModels, parseOpenCodeVersion } from "./opencode-cli";
import { resolveOpenCodeExecutable } from "./opencode-executable";

const model = (id: string) => ({
  id,
  displayName: id,
  defaultReasoningEffort: "none",
  supportedReasoningEfforts: [{ reasoningEffort: "none" }],
  runsOn: "OpenCode",
});

test("OpenCode CLI versions are parsed and older permission-unsafe versions are detectable", () => {
  assert.equal(parseOpenCodeVersion("OpenCode 2.2.3"), "2.2.3");
  assert.equal(parseOpenCodeVersion("2.3.0-beta.1"), "2.3.0");
  assert.equal(parseOpenCodeVersion("not a version"), null);
});

test("OpenCode model output becomes a bounded, de-duplicated catalog of provider/model IDs", () => {
  assert.deepEqual(parseOpenCodeModels([
    "anthropic/claude-sonnet-5-5",
    "openai/gpt-6.1-sol",
    "anthropic/claude-sonnet-5-5",
    "Models configured: 2",
    "",
  ].join("\n")), [model("anthropic/claude-sonnet-5-5"), model("openai/gpt-6.1-sol")]);
});

test("OpenCode run configuration restricts tools to the per-run Roqer MCP server", () => {
  const config = JSON.parse(openCodeRunConfig({ url: "http://127.0.0.1:1234/mcp", token: "run-secret" }));
  assert.deepEqual(config.mcp.servers.roqer, {
    type: "remote",
    url: "http://127.0.0.1:1234/mcp",
    oauth: false,
    codemode: false,
    headers: { Authorization: "Bearer run-secret" },
  });
  assert.deepEqual(config.agents.roqer.permissions, [
    { action: "*", resource: "*", effect: "deny" },
    { action: "roqer_*", resource: "*", effect: "allow" },
  ]);
  assert.deepEqual(config.policies.slice(0, 4), [
    { action: "mcp.use", resource: "*", effect: "deny" },
    { action: "mcp.use", resource: "roqer", effect: "allow" },
    { action: "tool.use", resource: "*", effect: "deny" },
    { action: "tool.use", resource: "roqer_*:*", effect: "allow" },
  ]);
  assert.ok(config.policies.some((rule: { action: string; resource: string; effect: string }) => rule.action === "plugin.use" && rule.effect === "deny"));
});

test("the child process does not inherit the Studio bridge credential or user-supplied inline config", () => {
  assert.deepEqual(openCodeEnvironment({
    PATH: "/bin",
    ROBLOX_STUDIO_AUTH_TOKEN: "studio-secret",
    OPENCODE_CONFIG_CONTENT: "untrusted override",
    OPENCODE_CONFIG: "/tmp/untrusted-config.json",
    OPENCODE_CONFIG_DIR: "/tmp/untrusted-config-dir",
    OPENCODE_PERMISSION: "untrusted override",
    ANTHROPIC_API_KEY: "user-provider-key",
  }), { PATH: "/bin", ANTHROPIC_API_KEY: "user-provider-key" });
});

test("the launched CLI gets a run-only MCP configuration without putting its bearer token in arguments", async () => {
  let captured: { args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
  const client = new OpenCodeClient({
    executable: process.execPath,
    version: "2.2.3",
    spawnProcess: (_executable, args, options) => {
      captured = { args, env: options.env };
      const child = spawn(process.execPath, ["-e", "process.stdout.write('ok')"], { stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end();
      return child;
    },
  });
  const child = await client.launch(["run", "--format", "json"], {
    cwd: process.cwd(),
    mcp: { url: "http://127.0.0.1:54321/mcp", token: "ephemeral-bearer" },
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", () => resolve());
  });
  assert.ok(captured);
  assert.deepEqual(captured.args, ["run", "--format", "json"]);
  assert.equal(captured.env.OPENCODE_DISABLE_PROJECT_CONFIG, "true");
  assert.equal(captured.env.OPENCODE_PURE, "true");
  assert.match(captured.env.OPENCODE_DB ?? "", /roqer-opencode-run-[^/]+[\\/]session\.sqlite$/);
  assert.match(captured.env.OPENCODE_CONFIG_CONTENT ?? "", /ephemeral-bearer/);
  assert.ok(!captured.args.includes("ephemeral-bearer"));
});

test("a manual OpenCode status check bypasses the short-lived model cache", async () => {
  let catalogReads = 0;
  const client = new OpenCodeClient({
    executable: "/opt/opencode",
    version: "2.2.3",
    spawnProcess: (_executable, args) => {
      if (args[0] === "models") catalogReads += 1;
      const output = args[0] === "models" ? "anthropic/claude-sonnet-5-5" : "2.2.3";
      return spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(output)})`], { stdio: ["pipe", "pipe", "pipe"] });
    },
  });

  const firstStatus = await client.getStatus();
  assert.equal(firstStatus.kind, "signed-in");
  assert.match(firstStatus.message, /Found 1 configured model\./);
  assert.equal((await client.getStatus()).kind, "signed-in");
  assert.equal(catalogReads, 1);
  assert.equal((await client.getStatus(true)).kind, "signed-in");
  assert.equal(catalogReads, 2);
});

test("OpenCode refuses to launch when its version cannot enforce the tool restrictions", async () => {
  const client = new OpenCodeClient({ executable: "/opt/opencode", version: "1.9.0" });
  await assert.rejects(client.launch([], {
    cwd: process.cwd(),
    mcp: { url: "http://127.0.0.1:1234/mcp", token: "token" },
  }), /requires OpenCode 2\.2\.3 or later/);
});

test("OpenCode Desktop's bundled CLI is detected on Windows without a PATH entry", async () => {
  const bundled = path.win32.join("C:\\Users\\test\\AppData\\Local", "Programs", "OpenCode", "resources", "opencode-cli.exe");
  assert.equal(await resolveOpenCodeExecutable({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
    fileExists: async (candidate) => candidate === bundled,
  }), bundled);
});

test("OpenCode executable resolution accepts an explicit binary override and reports a missing CLI", async () => {
  assert.equal(await resolveOpenCodeExecutable({ executable: "/opt/opencode" }), "/opt/opencode");
  await assert.rejects(
    resolveOpenCodeExecutable({ env: { PATH: "/no-such-directory", HOME: "/no-such-home" }, platform: "linux" }),
    /OpenCode CLI or Desktop app was not found/,
  );
});
