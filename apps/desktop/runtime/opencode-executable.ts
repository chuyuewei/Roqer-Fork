import fs from "node:fs/promises";
import path from "node:path";

import { ClientNotInstalledError } from "./client-not-installed";

export type OpenCodeExecutableLookupOptions = {
  executable?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Injected in tests so platform-specific install locations can be checked on any host. */
  fileExists?: (candidate: string) => Promise<boolean>;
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
  const home = platform === "win32" ? path.win32 : path.posix;
  if (homeDirectory) {
    candidates.push(...(platform === "win32"
      ? [
        home.join(homeDirectory, ".opencode", "bin", "opencode.exe"),
        ...(env.LOCALAPPDATA ? [home.join(env.LOCALAPPDATA, "Programs", "opencode", "opencode.exe")] : []),
      ]
      : [home.join(homeDirectory, ".opencode", "bin", "opencode"), home.join(homeDirectory, ".local", "bin", "opencode")]));
  }

  // OpenCode Desktop bundles the same CLI that its app uses. It is not always
  // added to PATH (notably on Windows), so discover the packaged binary too.
  const desktopNames = ["OpenCode", "OpenCode Beta", "OpenCode Dev"];
  if (platform === "win32" && env.LOCALAPPDATA) {
    candidates.push(...desktopNames.map((name) => home.join(env.LOCALAPPDATA!, "Programs", name, "resources", "opencode-cli.exe")));
  } else if (platform === "darwin") {
    for (const name of desktopNames) {
      candidates.push(home.join("/Applications", `${name}.app`, "Contents", "Resources", "opencode-cli"));
      if (homeDirectory) candidates.push(home.join(homeDirectory, "Applications", `${name}.app`, "Contents", "Resources", "opencode-cli"));
    }
  } else if (platform === "linux") {
    candidates.push(...desktopNames.map((name) => home.join("/opt", name, "resources", "opencode-cli")));
  }

  const fileExists = options.fileExists ?? isFile;
  for (const candidate of candidates) if (await fileExists(candidate)) return candidate;
  throw new ClientNotInstalledError("OpenCode CLI or Desktop app was not found. Install OpenCode from opencode.ai, or set WORKBENCH_OPENCODE_EXECUTABLE to the executable path.");
}
