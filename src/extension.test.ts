// ============================================================
// pi-persona — extension hooks against a real in-memory session
//
// Covers prompt-cache safety (the system prompt never carries mood; mood is a
// hidden message appended only when it changes), compaction recovery, the Pi
// 1.x bash exit code location and unsafe frontmatter rejection.
// ============================================================
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import personaExtension from "../extensions/index.js";
import { restorePersistentState, updatePersistentState } from "./persistence.js";
import { invalidateSoulCache, loadSoul } from "./soul-loader.js";

type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
interface MoodMessage { customType: string; content: string; display: boolean }

async function withAgentDir(fn: (agentDir: string) => Promise<void>): Promise<void> {
  const original = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-persona-extension-"));
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateSoulCache();
    await fn(agentDir);
  } finally {
    invalidateSoulCache();
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(agentDir, { recursive: true, force: true });
  }
}

function runtime() {
  const session = SessionManager.inMemory();
  const hooks = new Map<string, Hook>();
  const sent: { message: MoodMessage; options: unknown }[] = [];
  const queued = { pending: false };
  personaExtension({
    on: (name: string, handler: Hook) => { hooks.set(name, handler); },
    sendMessage: (message: MoodMessage, options: unknown) => { sent.push({ message, options }); },
    registerCommand: () => {},
  } as unknown as ExtensionAPI);
  const ctx = { hasUI: false, sessionManager: session, hasPendingMessages: () => queued.pending };
  const run = async (name: string, event: unknown = {}) => {
    const result = await hooks.get(name)!(event, ctx);
    const message = (result as { message?: MoodMessage } | undefined)?.message;
    if (name === "before_agent_start" && message) {
      session.appendCustomMessageEntry(message.customType, message.content, message.display);
    }
    return result as { systemPrompt?: string; message?: MoodMessage } | undefined;
  };
  return Object.assign(run, { session, sent, queued });
}

const start = (messageType: "user" | "custom" = "user", prompt = "next task") =>
  messageType === "user"
    ? { messageType, prompt, systemPrompt: "Stable system" }
    : { messageType, message: {}, systemPrompt: "Stable system" };

test("mood is a hidden appended snapshot, never part of the system prompt", async () => {
  await withAgentDir(async (agentDir) => {
    writeFileSync(path.join(agentDir, "SOUL.md"), "A helpful familiar.");
    const run = runtime();
    await run("session_start");

    const first = await run("before_agent_start", start());
    assert.match(first!.systemPrompt!, /A helpful familiar\./);
    assert.doesNotMatch(first!.systemPrompt!, /## Your Current Emotion|%/);
    assert.equal(first!.message?.display, false);
    assert.match(first!.message!.content, /## Your Current Emotion/);

    const second = await run("before_agent_start", start());
    assert.equal(second!.systemPrompt, first!.systemPrompt, "the cached prefix stays identical");
    assert.equal(second!.message, undefined, "an unchanged mood is not appended again");

    await updatePersistentState((state) => ({ ...state, lastAngle: 270, lastIntensity: 0.9, lastInteraction: Date.now() }));
    const third = await run("before_agent_start", start());
    assert.equal(third!.systemPrompt, first!.systemPrompt);
    assert.ok(third!.message, "a changed mood appends a new snapshot");
    assert.notEqual(third!.message.content, first!.message!.content);
  });
});

test("compaction recovery resends a dropped snapshot only for an existing continuation", async () => {
  await withAgentDir(async (agentDir) => {
    writeFileSync(path.join(agentDir, "SOUL.md"), "A helpful familiar.");
    const run = runtime();
    await run("session_start");

    await run("session_compact", { reason: "threshold", willRetry: false });
    assert.equal(run.sent.length, 0, "an ordinary compaction starts no extra turn");

    await run("session_compact", { reason: "overflow", willRetry: true });
    assert.equal(run.sent.length, 1);
    assert.deepEqual(run.sent[0].options, { deliverAs: "steer" });
    const message = run.sent[0].message;
    run.session.appendCustomMessageEntry(message.customType, message.content, message.display);

    await run("session_compact", { reason: "overflow", willRetry: true });
    assert.equal(run.sent.length, 1, "a snapshot still in context is not resent");
  });
});

test("bash exit codes come from structuredContent, and custom runs never count as acceptance", async () => {
  await withAgentDir(async (agentDir) => {
    writeFileSync(path.join(agentDir, "SOUL.md"), "A helpful familiar.");
    const run = runtime();
    await run("session_start");
    const triggers = () => restorePersistentState().history.map((entry) => entry.trigger);

    await run("tool_result", { toolName: "bash", input: { command: "npm test" }, details: {}, structuredContent: { exit_code: 0 }, isError: false });
    assert.deepEqual(triggers(), ["test_pass"]);

    await run("agent_start");
    await run("agent_end", { messages: [{ role: "user", content: "add a button", timestamp: 1 }] });
    await run("before_agent_start", start("custom"));
    assert.ok(!triggers().includes("implicit_acceptance"), "a background custom message is not user acceptance");
    await run("before_agent_start", start("user", "now add another one"));
    assert.equal(triggers().filter((trigger) => trigger === "implicit_acceptance").length, 1);
  });
});

test("executable or malformed frontmatter is never evaluated and disables the soul", async () => {
  await withAgentDir(async (agentDir) => {
    const probe = globalThis as typeof globalThis & { __personaUnsafe?: boolean };
    const warnings: string[] = [];
    for (const fence of ["---js", "---javascript", "\uFEFF---javascript"]) {
      invalidateSoulCache();
      writeFileSync(path.join(agentDir, "SOUL.md"), `${fence}\n(globalThis.__personaUnsafe = true, {})\n---\nBody`);
      assert.equal(loadSoul({ onWarning: (message) => warnings.push(message) }), null);
      assert.equal(probe.__personaUnsafe, undefined);
    }
    assert.equal(warnings.length, 3);

    invalidateSoulCache();
    writeFileSync(path.join(agentDir, "SOUL.md"), "Body");
    writeFileSync(path.join(agentDir, "IDENTIFY.md"), "\uFEFF---\nname: BOM persona\n---\n");
    assert.equal(loadSoul()?.name, "BOM persona");
  });
});
