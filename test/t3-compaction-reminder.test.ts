import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, beforeEach, test } from "node:test";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  convertToLlm, createAgentSession, DefaultResourceLoader, discoverAndLoadExtensions,
  ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pi-reminder-"));
const extension = resolve("extensions/t3-compaction-reminder.ts");
const flag = "t3-compaction-reminder";
const originalThread = process.env.T3CODE_THREAD_ID;
beforeEach(() => { process.env.T3CODE_THREAD_ID = "test-thread"; });
after(() => {
  if (originalThread === undefined) delete process.env.T3CODE_THREAD_ID;
  else process.env.T3CODE_THREAD_ID = originalThread;
  rmSync(dir, { recursive: true, force: true });
});
const runtime = await ModelRuntime.create({
  authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models"), refreshOnCreate: false,
});

async function fixture(enabled = true) {
  const loaded = await discoverAndLoadExtensions([extension], dir, dir);
  assert.deepEqual(loaded.errors, []);
  if (enabled) loaded.runtime.flagValues.set(flag, true);
  const manager = SessionManager.inMemory(dir);
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, manager, new ModelRegistry(runtime));
  async function compact(reason: "manual" | "threshold" | "overflow" = "manual") {
    manager.appendCompaction("Summary", null, 5000);
    // Match Pi's lookup even when the new summary is identical to an earlier one.
    const entry = manager.getEntries().find(e => e.type === "compaction" && e.summary === "Summary");
    assert.ok(entry?.type === "compaction");
    await runner.emit({ type: "session_compact", compactionEntry: entry, reason,
      fromExtension: false, willRetry: reason === "overflow" });
  }
  const request = () => runner.emitContext(manager.buildSessionProjection().messages);
  async function finish(stopReason: "stop" | "toolUse" | "error" | "aborted") {
    await runner.emitMessageEnd({ type: "message_end", message: {
      role: "assistant", timestamp: Date.now(), content: [], stopReason,
      provider: "test", api: "openai-responses", model: "test",
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
  }
  return { manager, runner, compact, request, finish };
}

test("off by default and outside T3; startup and failed compactions do not arm it", async () => {
  const off = await fixture(false);
  await off.compact();
  assert.deepEqual(await off.request(), off.manager.buildSessionProjection().messages);
  const { runner, request, compact, manager } = await fixture();
  assert.deepEqual(await request(), []);
  await runner.emit({ type: "session_compact_failed", reason: "manual", aborted: true, fromExtension: false, willRetry: false });
  assert.deepEqual(await request(), []);
  delete process.env.T3CODE_THREAD_ID;
  await compact();
  assert.deepEqual(await request(), manager.buildSessionProjection().messages);
});

test("one successful response per reminder, including overflow and consecutive compactions", async () => {
  const { manager, request, compact, finish } = await fixture();
  for (const reason of ["manual", "threshold", "overflow"] as const) {
    await compact(reason);
    const saved = manager.buildSessionProjection().messages;
    const first = await request();
    assert.deepEqual(first.slice(0, -1), saved);
    const note = first.at(-1);
    assert.ok(note?.role === "custom" && !note.display && typeof note.content === "string");
    assert.match(note.content, /read .*t3-code\/SKILL.md/);
    assert.match(note.content, /Bei Code.*softwareentwicklung\/SKILL.md/);
    assert.match(note.content, /keine weiteren Aufrufe/);
    assert.equal(convertToLlm(first).at(-1)?.role, "user");
    await finish("stop");
    assert.deepEqual(await request(), saved);
    assert.deepEqual(manager.buildSessionProjection().messages, saved);
  }
  await compact();
  await compact();
  assert.equal((await request()).filter(m => m.role === "custom").length, 1);
});

test("retrying a failed or aborted request keeps the reminder until a tool round succeeds", async () => {
  const { manager, request, compact, finish } = await fixture();
  await compact();
  for (const reason of ["error", "aborted", "toolUse"] as const) {
    assert.equal((await request()).filter(m => m.role === "custom").length, 1);
    await finish(reason);
  }
  assert.deepEqual(await request(), manager.buildSessionProjection().messages);
});

test("branch visits preserve independent reminders, reload clears them", async () => {
  const { runner, manager, request, compact, finish } = await fixture();
  const root = manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
  await compact();
  const branch = manager.getLeafId();
  assert.ok(branch);
  manager.branch(root);
  assert.deepEqual(await request(), manager.buildSessionProjection().messages);
  await finish("stop");
  await compact();
  assert.equal((await request()).at(-1)?.role, "custom");
  await finish("stop");
  manager.branch(branch);
  assert.equal((await request()).at(-1)?.role, "custom");
  await runner.emit({ type: "session_start", reason: "reload" });
  assert.deepEqual(await request(), manager.buildSessionProjection().messages);
});

test("real Pi threshold compaction resumes between tool rounds without a new prompt", async t => {
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 },
    cacheWarming: "off", retry: { enabled: false },
  });
  const events: string[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, additionalExtensionPaths: [extension],
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [pi => {
      pi.on("before_agent_start", () => { events.push("start"); });
      pi.on("session_before_compact", ({ preparation }) => ({ compaction: {
        summary: "Continue the task", firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      } }));
      pi.on("session_compact", event => { events.push(event.reason); });
    }],
  });
  await resourceLoader.reload();
  resourceLoader.getExtensions().runtime.flagValues.set(flag, true);
  const model = runtime.getModel("openai", "gpt-4o");
  assert.ok(model);
  t.mock.method(runtime, "hasConfiguredAuth", () => true);
  const manager = SessionManager.inMemory(dir);
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, model, modelRuntime: runtime, resourceLoader,
    settingsManager, sessionManager: manager, tools: ["read"],
  });
  t.after(() => session.dispose());
  writeFileSync(join(dir, "sample.txt"), "sample");
  // Use real Pi tools, projection and turn loop, but no network or user credentials.
  let round = 0;
  session.agent.streamFunction = (selected, context) => {
    round++;
    assert.ok(round <= 4);
    events.push(JSON.stringify(context.messages).includes("t3-code/SKILL.md") ? "reminded" : "plain");
    const tool = round === 2 || round === 3;
    const input = round === 2 ? selected.contextWindow : 100;
    const message: AssistantMessage = {
      role: "assistant", timestamp: Date.now(), provider: selected.provider, api: selected.api, model: selected.id,
      stopReason: tool ? "toolUse" : "stop",
      content: tool ? [{ type: "toolCall", name: "read", id: `test-${round}`, arguments: { path: "sample.txt" } }]
        : [{ type: "text", text: "done" }],
      usage: { input, output: 1, totalTokens: input + 1, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message });
    stream.end();
    return stream;
  };
  await session.bindExtensions({});
  await session.prompt("Earlier history");
  await session.prompt("Check the sample");
  assert.deepEqual(events, ["start", "plain", "start", "plain", "threshold", "reminded", "plain"]);
  assert.doesNotMatch(JSON.stringify(manager.getEntries()), /t3-code\/SKILL.md/);
});
