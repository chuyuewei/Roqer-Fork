import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";

import type { PlannerContext } from "./run-engine";
import { createOpenCodePlanner, readOpenCodeEvent } from "./opencode-planner";
import type { SkillLibrary } from "./skill-library";

test("OpenCode's JSON stream adapter reads text, tool names, usage and errors", () => {
  assert.deepEqual(readOpenCodeEvent(JSON.stringify({ type: "text", part: { text: "Hello" } })), {
    type: "text", text: "Hello",
  });
  assert.deepEqual(readOpenCodeEvent(JSON.stringify({
    type: "message.part.updated",
    properties: { delta: " there", part: { type: "text", text: "Hello there" } },
  })), { type: "message.part.updated", text: " there" });
  assert.deepEqual(readOpenCodeEvent(JSON.stringify({ type: "tool_use", part: { tool: "roqer_studio_tool" } })), {
    type: "tool_use", tool: "roqer_studio_tool",
  });
  assert.deepEqual(readOpenCodeEvent(JSON.stringify({ type: "step_finish", tokens: { input: 5, output: 2, cache_read: 3 } })), {
    type: "step_finish", usage: { input: 5, output: 2, cache_read: 3 },
  });
  assert.equal(readOpenCodeEvent(JSON.stringify({ type: "error", error: { message: "provider unavailable" } }))?.error, "provider unavailable");
});

test("malformed OpenCode events are ignored rather than being interpreted as model activity", () => {
  assert.equal(readOpenCodeEvent("not json"), null);
  assert.equal(readOpenCodeEvent("[]"), null);
});

test("a note entered mid-run is sent in a second OpenCode turn before being marked delivered", async () => {
  const controller = new AbortController();
  const notes = [{ text: "Also include a bright blue border.", images: [] }];
  const launches: string[][] = [];
  const promptFiles: string[] = [];
  let delivered = 0;
  let turn = 0;
  const library = { catalog: [], load: async () => { throw new Error("No skills in this test."); } } as SkillLibrary;
  const context: PlannerContext = {
    prompt: "Create a menu.",
    conversation: { messages: [], truncated: false },
    images: [],
    instanceId: "studio-test",
    autoPlaytest: false,
    signal: controller.signal,
    status: () => undefined,
    progress: () => undefined,
    outputTokens: () => undefined,
    contextUsage: () => undefined,
    runUsage: () => undefined,
    say: () => undefined,
    recordChange: () => undefined,
    recordEvidence: () => undefined,
    setTasks: () => undefined,
    tasks: () => [],
    changes: () => [],
    evidence: () => [],
    decisions: () => [],
    takeSteers: () => [],
    takeNotes: () => notes.splice(0),
    steersRead: (count) => { delivered += count; },
    askUser: async (_question, choices) => choices[0],
    checkCompletion: () => ({ verified: true, issues: [] }),
    call: async () => ({ ok: true, data: {}, text: "", httpStatus: 200, durationMs: 0 }),
  };
  const planner = createOpenCodePlanner({
    launcher: {
      launch: async (args) => {
        launches.push(args);
        const fileFlag = args.indexOf("--file");
        promptFiles.push(await fs.readFile(args[fileFlag + 1], "utf8"));
        turn += 1;
        const text = turn === 1 ? "First pass." : "Border added.";
        const line = JSON.stringify({ type: "text", part: { text } });
        const script = `process.stdout.write(${JSON.stringify(`${line}\n`)})`;
        const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
        child.stdin.end();
        return child;
      },
    },
    cwd: process.cwd(),
    model: "openai/example",
    agent: { id: "test", version: "1", systemInstructions: "system", developerInstructions: "developer", skills: [] },
    skillLibrary: library,
    tempDirectory: process.env.TMPDIR,
  });

  const result = await planner.run(context);
  assert.equal(result, "Border added.");
  assert.equal(launches.length, 2);
  assert.match(launches[1].at(-1) ?? "", /attached Roqer instructions/);
  assert.match(promptFiles[1], /bright blue border/);
  assert.equal(delivered, 1);
});
