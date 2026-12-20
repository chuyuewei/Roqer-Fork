import fs from "node:fs/promises";
import path from "node:path";

import { ClientNotInstalledError } from "./client-not-installed";

export type OpenCodeExecutableLookupOptions = {
  executable?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

/** Resolve OpenCode without a shell or relying on a GUI app's inherited PATH. */
export async function resolveOpenCodeExecutable(options: OpenCodeExecutableLookupOptions = {}): Promise<string> {
  if (options.executable) return options.executable;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (env.WORKBENCH_OPENCODE_EXECUTABLE) return env.WORKBENCH_OPENCODE_EXECUTABLE;

  const delimiter = platform === "win32" ? ";" : ":";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const names = platform === "win32" ? ["opencode.exe", "opencode"] : ["opencode"];
  const candidates = (env.PATH ?? "").split(delimiter).filter(Boolean).flatMap((directory) =>
    names.map((name) => join(directory.replace(/^"|"$/g, ""), name)));
  const homeDirectory = env.HOME ?? env.USERPROFILE;
  if (homeDirectory) {
    const home = platform === "win32" ? path.win32 : path.posix;
    candidates.push(...(platform === "win32"
      ? [
        home.join(homeDirectory, ".opencode", "bin", "opencode.exe"),
        ...(env.LOCALAPPDATA ? [home.join(env.LOCALAPPDATA, "Programs", "opencode", "opencode.exe")] : []),
      ]
      : [home.join(homeDirectory, ".opencode", "bin", "opencode"), home.join(homeDirectory, ".local", "bin", "opencode")]));
  }
  for (const candidate of candidates) if (await isFile(candidate)) return candidate;
  throw new ClientNotInstalledError("OpenCode CLI was not found. Install it from opencode.ai, or set WORKBENCH_OPENCODE_EXECUTABLE to the executable path.");
}
