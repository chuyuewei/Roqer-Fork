import assert from "node:assert/strict";
import test from "node:test";

import { openOpenCodeDesktop, resolveOpenCodeDesktopAppPath } from "./opencode-desktop";

test("OpenCode Desktop lookup finds the per-user Windows installation", async () => {
  const wanted = "C:\\Users\\test\\AppData\\Local\\Programs\\OpenCode\\OpenCode.exe";
  const actual = await resolveOpenCodeDesktopAppPath({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local" },
    pathExists: async (candidate) => candidate === wanted,
  });
  assert.equal(actual, wanted);
});

test("OpenCode Desktop lookup finds a macOS app bundle", async () => {
  const wanted = "/Applications/OpenCode.app";
  const actual = await resolveOpenCodeDesktopAppPath({
    platform: "darwin",
    env: {},
    pathExists: async (candidate) => candidate === wanted,
  });
  assert.equal(actual, wanted);
});

test("OpenCode Desktop lookup finds the Linux desktop executable on PATH", async () => {
  const wanted = "/home/test/bin/opencode-desktop";
  const actual = await resolveOpenCodeDesktopAppPath({
    platform: "linux",
    env: { HOME: "/home/test", PATH: "/home/test/bin" },
    pathExists: async (candidate) => candidate === wanted,
  });
  assert.equal(actual, wanted);
});

test("OpenCode Desktop lookup honors an explicit app path and reports a missing install", async () => {
  assert.equal(await resolveOpenCodeDesktopAppPath({
    platform: "linux",
    env: { WORKBENCH_OPENCODE_DESKTOP: "/custom/OpenCode.AppImage" },
    pathExists: async (candidate) => candidate === "/custom/OpenCode.AppImage",
  }), "/custom/OpenCode.AppImage");
  await assert.rejects(
    resolveOpenCodeDesktopAppPath({ platform: "linux", env: {}, pathExists: async () => false }),
    /OpenCode Desktop was not found/,
  );
});

test("Connect opens the resolved Windows app with the system app launcher", async () => {
  const opened: string[] = [];
  await openOpenCodeDesktop({
    platform: "win32",
    env: { WORKBENCH_OPENCODE_DESKTOP: "C:\\OpenCode\\OpenCode.exe" },
    pathExists: async () => true,
    openPath: async (candidate) => { opened.push(candidate); return ""; },
  });
  assert.deepEqual(opened, ["C:\\OpenCode\\OpenCode.exe"]);
});

test("Connect asks macOS Launch Services to open the selected app bundle", async () => {
  const launched: Array<{ command: string; args: readonly string[] }> = [];
  await openOpenCodeDesktop({
    platform: "darwin",
    env: { WORKBENCH_OPENCODE_DESKTOP: "/Applications/OpenCode.app" },
    pathExists: async () => true,
    spawnProcess: async (command, args) => { launched.push({ command, args }); },
  });
  assert.deepEqual(launched, [{ command: "open", args: ["-a", "/Applications/OpenCode.app"] }]);
});

test("Connect launches the Linux desktop executable directly, not its CLI", async () => {
  const launched: Array<{ command: string; args: readonly string[] }> = [];
  await openOpenCodeDesktop({
    platform: "linux",
    env: { WORKBENCH_OPENCODE_DESKTOP: "/opt/opencode/opencode-desktop" },
    pathExists: async () => true,
    spawnProcess: async (command, args) => { launched.push({ command, args }); },
  });
  assert.deepEqual(launched, [{ command: "/opt/opencode/opencode-desktop", args: [] }]);
});
