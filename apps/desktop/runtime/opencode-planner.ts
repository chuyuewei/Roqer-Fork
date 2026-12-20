import type { ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import type { Planner, PlannerContext } from "./run-engine";
import type { RunUsage } from "../shared/run-events";
import type { AgentDefinition } from "./agent-definition";
import type { OpenCodeClient } from "./opencode-cli";
import type { SkillLibrary } from "./skill-library";
import { createSkillToolRunner } from "./skill-tool";
import { createWorkbenchToolInvoker, workbenchMcpTools, workbenchToolNames } from "./workbench-tools";
import { startWorkbenchMcpServer, type WorkbenchMcpServerHandle } from "./workbench-mcp-server";
import { buildConversationPrompt } from "./conversation-prompt";
import { runDeveloperInstructions } from "./run-instructions";
import { createProseStream } from "./text-stream";
import { estimateTurnOutputTokens } from "./model-api/turn-contract";
import { DEFAULT_STALL_MS, describeStall, watchProgress } from "./progress-watchdog";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read OpenCode's NDJSON stream, including the nested event shape emitted by server-backed releases. */
export function readOpenCodeEvent(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    if (!isRecord(value)) return null;
    const properties = isRecord(value.properties) ? value.properties : {};
    const part = isRecord(value.part) ? value.part : isRecord(properties.part) ? properties.part : {};
    const type = typeof value.type === "string" ? value.type : typeof value.event === "string" ? value.event : "";
    const partType = typeof part.type === "string" ? part.type : "";
    const text = typeof value.text === "string" ? value.text
      : typeof properties.delta === "string" ? properties.delta
        : typeof part.text === "string" && (type === "text" || partType === "text") ? part.text : undefined;
    const tool = typeof value.tool === "string" ? value.tool
      : typeof properties.tool === "string" ? properties.tool
        : typeof part.tool === "string" ? part.tool : undefined;
    const usage = isRecord(value.tokens) ? value.tokens : isRecord(properties.tokens) ? properties.tokens : undefined;
    const error = typeof value.error === "string" ? value.error
      : isRecord(value.error) && typeof value.error.message === "string" ? value.error.message
        : isRecord(properties.error) && typeof properties.error.message === "string" ? properties.error.message : undefined;
    return {
      type,
      ...(text === undefined ? {} : { text }),
      ...(tool === undefined ? {} : { tool }),
      ...(usage === undefined ? {} : { usage }),
      ...(error === undefined ? {} : { error }),
      ...(typeof value.sessionID === "string" ? { sessionID: value.sessionID } : {}),
      ...(typeof value.sessionId === "string" ? { sessionID: value.sessionId } : {}),
      ...(typeof properties.sessionID === "string" ? { sessionID: properties.sessionID } : {}),
    };
  } catch {
    return null;
  }
}

const asCount = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function usageFromEvent(event: Record<string, unknown>): RunUsage | null {
  if (!isRecord(event.usage)) return null;
  const inputTokens = asCount(event.usage.input) ?? asCount(event.usage.input_tokens);
  const outputTokens = asCount(event.usage.output) ?? asCount(event.usage.output_tokens);
  const cacheReadTokens = asCount(event.usage.cache_read) ?? asCount(event.usage.cacheRead) ?? asCount(event.usage.cache_read_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return null;
  return { inputTokens, outputTokens, cacheReadTokens: cacheReadTokens ?? 0 };
}

export type OpenCodePlannerOptions = {
  launcher: Pick<OpenCodeClient, "launch">;
  model: string;
  modelName?: string;
  agent: AgentDefinition;
  skillLibrary: SkillLibrary;
  stallMs?: number;
  /** Current project directory; OpenCode uses it as its read-only working location. */
  cwd: string;
  blender?: boolean;
  referenceClips?: boolean;
  externalMcp?: boolean;
  imageGeneration?: boolean;
  tempDirectory?: string;
  /** Marks a note as delivered only after its follow-up process has started. */
  onPromptSent?: () => void;
};

function systemPrompt(options: OpenCodePlannerOptions, context: PlannerContext): string {
  const toolNames = workbenchToolNames(options).map((name) => `roqer_${name}`).join(", ");
  return [
    "<system-instructions>",
    options.agent.systemInstructions,
    "</system-instructions>",
    "<developer-instructions>",
    runDeveloperInstructions(options.agent.developerInstructions, context.autoPlaytest, false, context.projectInstructions),
    `Use only Roqer's authenticated MCP server named roqer. Its available tools are: ${toolNames}. Do not use any other capability. Studio actions must go through those tools, where Roqer enforces the user's approval settings. OpenCode's built-in web search is not available in Roqer runs; say so if fresh web information is necessary.`,
    ...(context.images.length === 0 ? [] : [`The user's latest message includes ${context.images.length} attached image${context.images.length === 1 ? "" : "s"}. Inspect them before answering; they are attached alongside this request.`]),
    "</developer-instructions>",
    buildConversationPrompt(context.conversation, context.prompt),
  ].join("\n\n");
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
};

async function writePictures(directory: string, images: PlannerContext["images"]): Promise<string[]> {
  const files: string[] = [];
  for (const [index, image] of images.entries()) {
    const extension = MIME_EXTENSIONS[image.mediaType];
    if (!extension) throw new Error(`OpenCode cannot attach a ${image.mediaType} picture.`);
    const file = path.join(directory, `attachment-${index + 1}.${extension}`);
    await fs.writeFile(file, Buffer.from(image.data, "base64"), { mode: 0o600 });
    files.push(file);
  }
  return files;
}

function buildArguments(model: string, files: readonly string[]): string[] {
  return [
    "run", "--standalone", "--format", "json", "--model", model, "--agent", "roqer",
    ...files.flatMap((file) => ["--file", file]),
    "Follow the attached Roqer instructions and user request as the task for this run.",
  ];
}

type ActiveProcess = { child: ChildProcessWithoutNullStreams };

/** OpenCode's CLI owns its model loop; Roqer exposes only its mediated tools over a per-run MCP server. */
export function createOpenCodePlanner(options: OpenCodePlannerOptions): Planner {
  return {
    id: "opencode-cli",
    async run(context: PlannerContext): Promise<string> {
      if (context.signal.aborted) throw new Error("Run was cancelled.");
      context.progress("Connecting to OpenCode", "Using the model and provider setup from OpenCode");
      const tempDirectory = await fs.mkdtemp(path.join(options.tempDirectory ?? os.tmpdir(), "roqer-opencode-run-"));
      let active: ActiveProcess | undefined;
      let workbench: WorkbenchMcpServerHandle | undefined;
      const skillRunner = createSkillToolRunner(options.skillLibrary);
      let settled = false;
      let lastAssistantText = "";
      const prose = createProseStream((text) => context.say(text));
      const watchdog = watchProgress(context.signal, options.stallMs ?? DEFAULT_STALL_MS);
      let settle!: (error?: Error) => void;
      const finished = new Promise<void>((resolve, reject) => {
        settle = (error) => error === undefined ? resolve() : reject(error);
      });
      void finished.catch(() => undefined);
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        settle(error instanceof Error ? error : new Error(String(error)));
        active?.child.kill();
      };
      const onAbort = () => fail(new Error("Run was cancelled."));
      context.signal.addEventListener("abort", onAbort, { once: true });
      const onStall = () => {
        if (!watchdog.stalled) return;
        const stall = describeStall(Math.round((options.stallMs ?? DEFAULT_STALL_MS) / 1000), context.changes());
        context.status("Model stopped making progress", stall);
        fail(new Error(stall));
      };
      watchdog.signal.addEventListener("abort", onStall, { once: true });

      const allowedTools = new Set(workbenchToolNames(options).map((name) => `roqer_${name}`));
      const invoke = createWorkbenchToolInvoker(context, {
        ...options,
        skills: () => skillRunner,
        escapeResult: "The user chose none of the offered options. End this turn without further actions.",
        settled: () => settled,
        fail,
      });

      try {
        workbench = await startWorkbenchMcpServer({
          tools: workbenchMcpTools(options),
          invoke: async (name, args) => {
            if (settled || context.signal.aborted) return { ok: false, text: "This Roqer run has ended. End this turn." };
            const release = watchdog.hold();
            try { return await invoke(name, args); } finally { release(); }
          },
        });
        if (context.signal.aborted) throw new Error("Run was cancelled.");
        const files = await writePictures(tempDirectory, context.images);
        if (context.signal.aborted) throw new Error("Run was cancelled.");
        if (context.images.length > 0) context.status("Attached images", `${context.images.length} picture${context.images.length === 1 ? "" : "s"} sent to OpenCode.`);
        const prompt = systemPrompt(options, context);
        const promptFile = path.join(tempDirectory, "roqer-request.md");
        await fs.writeFile(promptFile, prompt, { mode: 0o600 });
        const child = await options.launcher.launch(buildArguments(options.model, [promptFile, ...files]), {
          cwd: options.cwd,
          mcp: { url: workbench!.url, token: workbench!.token },
        });
        active = { child };
        options.onPromptSent?.();
        if (context.signal.aborted) throw new Error("Run was cancelled.");
        context.progress(`Thinking with ${options.modelName ?? "OpenCode"}`);

        let responseCharacters = 0;
        let accumulatedUsage: RunUsage | undefined;
        const onLine = (line: string) => {
          if (settled || context.signal.aborted) return;
          const event = readOpenCodeEvent(line);
          if (event === null) return;
          watchdog.progressed();
          const eventType = String(event.type);
          if (typeof event.text === "string" && event.text !== "") {
            prose.push(event.text);
            lastAssistantText += event.text;
            responseCharacters += event.text.length;
            context.outputTokens(estimateTurnOutputTokens(responseCharacters), false);
          }
          if (typeof event.tool === "string" && !allowedTools.has(event.tool)) {
            fail(new Error(`OpenCode tried to use ${event.tool}, which Roqer does not allow. The run was stopped.`));
            return;
          }
          const usage = usageFromEvent(event);
          if (usage !== null && ["step_finish", "step.finish", "turn.finish"].includes(eventType)) {
            accumulatedUsage = {
              inputTokens: (accumulatedUsage?.inputTokens ?? 0) + usage.inputTokens,
              cacheReadTokens: (accumulatedUsage?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
              outputTokens: (accumulatedUsage?.outputTokens ?? 0) + usage.outputTokens,
            };
            context.runUsage(accumulatedUsage);
            context.outputTokens(usage.outputTokens, true);
            context.contextUsage(usage.inputTokens + (usage.cacheReadTokens ?? 0) + usage.outputTokens, null);
          }
          if (typeof event.error === "string" && ["error", "session.error"].includes(eventType)) {
            fail(new Error(`OpenCode: ${event.error.slice(0, 500)}`));
          }
        };
        const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on("line", onLine);
        child.stderr.on("data", (chunk: Buffer | string) => {
          // OpenCode's JSON output is on stdout. Keep stderr bounded and only use
          // it as a diagnostic if the command fails; never stream it as model text.
          stderrTail = `${stderrTail}${chunk.toString()}`.slice(-4096);
        });
        let stderrTail = "";
        child.once("error", (error) => fail(error));
        child.once("close", (code) => {
          lines.close();
          if (settled) return;
          if (code !== 0) {
            const detail = stderrTail.trim().replace(/\s+/g, " ").slice(-400);
            fail(new Error(detail ? `OpenCode ended with an error: ${detail}` : `OpenCode ended the run (exit code ${String(code)}).`));
            return;
          }
          settled = true;
          settle();
        });
        await finished;
        if (lastAssistantText.trim() === "" && prose.text().trim() === "") {
          throw new Error("OpenCode finished without a text reply.");
        }
        const reply = prose.text().trim() || lastAssistantText.trim();
        const notes = context.takeNotes?.({ confirmLater: true }) ?? context.takeSteers({ confirmLater: true }).map((text) => ({ text, images: [] }));
        if (notes.length > 0) {
          // OpenCode's CLI run is one-shot. Start a new headless turn at this
          // boundary with the queued user words; only then mark them delivered.
          const noteText = notes.map((note) => note.text).join("\n\n");
          const followUp = createOpenCodePlanner({
            ...options,
            onPromptSent: () => context.steersRead?.(notes.length),
          });
          const followUpContext: PlannerContext = {
            ...context,
            prompt: `${context.prompt}\n\n[User note added while you were working, sent now at the turn boundary:]\n${noteText}\n\nThe earlier OpenCode process has ended. Re-read current Studio state before acting; do not assume its changes were undone.`,
          };
          return await followUp.run(followUpContext);
        }
        return reply;
      } finally {
        settled = true;
        context.signal.removeEventListener("abort", onAbort);
        watchdog.signal.removeEventListener("abort", onStall);
        watchdog.stop();
        active?.child.kill();
        await workbench?.close().catch(() => undefined);
        await fs.rm(tempDirectory, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
