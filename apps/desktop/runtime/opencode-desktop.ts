import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

import { ClientNotInstalledError } from "./client-not-installed";

export type OpenCodeDesktopLookupOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Injectable so platform-specific app locations can be checked on any host. */
  pathExists?: (candidate: string) => Promise<boolean>;
};

export type OpenCodeDesktopLaunchOptions = OpenCodeDesktopLookupOptions & {
  /** Electron's shell.openPath; used for Windows executables and macOS app bundles. */
  openPath?: (candidate: string) => Promise<string>;
  spawnProcess?: (command: string, args: readonly string[]) => Promise<void>;
};

async function exists(candidate: string): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

/** Find the official OpenCode Desktop app without assuming a GUI-launched PATH. */
export async function resolveOpenCodeDesktopAppPath(options: OpenCodeDesktopLookupOptions = {}): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const home = env.HOME ?? env.USERPROFILE;
  const candidates: string[] = [];

  if (env.WORKBENCH_OPENCODE_DESKTOP) candidates.push(env.WORKBENCH_OPENCODE_DESKTOP);
  if (platform === "win32") {
    // OpenCode's per-user Windows install and its machine-wide equivalents.
    for (const root of [env.LOCALAPPDATA, env.ProgramFiles, env["ProgramFiles(x86)"]].filter((value): value is string => Boolean(value))) {
      for (const folder of ["OpenCode", "OpenCode Desktop"]) {
        for (const executable of ["OpenCode.exe", "opencode-desktop.exe"]) {
          candidates.push(paths.join(root, "Programs", folder, executable), paths.join(root, folder, executable));
        }
      }
    }
    for (const directory of (env.PATH ?? "").split(";")) {
      if (directory) candidates.push(paths.join(directory.replace(/^"|"$/g, ""), "opencode-desktop.exe"));
    }
    if (env.APPDATA) {
      for (const folder of ["OpenCode.lnk", "OpenCode Desktop.lnk"]) {
        candidates.push(paths.join(env.APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", folder));
      }
    }
  } else if (platform === "darwin") {
    for (const parent of ["/Applications", ...(home ? [paths.join(home, "Applications")] : [])]) {
      candidates.push(paths.join(parent, "OpenCode.app"), paths.join(parent, "OpenCode Desktop.app"));
    }
  } else if (platform === "linux") {
    const executable = "opencode-desktop";
    if (home) candidates.push(paths.join(home, ".local", "bin", executable));
    for (const directory of ["/usr/bin", "/usr/local/bin", "/opt/opencode", "/opt/opencode-desktop", ...(env.PATH ?? "").split(":")]) {
      if (directory) candidates.push(paths.join(directory, executable));
    }
  }

  const pathExists = options.pathExists ?? exists;
  for (const candidate of candidates) if (await pathExists(candidate)) return candidate;
  throw new ClientNotInstalledError("OpenCode Desktop was not found. Install it from opencode.ai, then try Connect again.");
}

function spawnDetached(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** Launch the installed GUI app; this deliberately does not run its bundled CLI. */
export async function openOpenCodeDesktop(options: OpenCodeDesktopLaunchOptions = {}): Promise<string> {
  const platform = options.platform ?? process.platform;
  const appPath = await resolveOpenCodeDesktopAppPath(options);
  if (platform === "linux") {
    await (options.spawnProcess ?? spawnDetached)(appPath, []);
    return appPath;
  }
  if (platform === "darwin") {
    await (options.spawnProcess ?? spawnDetached)("open", ["-a", appPath]);
    return appPath;
  }
  const openPath = options.openPath;
  if (!openPath) throw new Error("OpenCode Desktop cannot be opened from this process.");
  const error = await openPath(appPath);
  if (error) throw new Error(error);
  return appPath;
}
