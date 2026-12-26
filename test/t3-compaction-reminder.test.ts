import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, beforeEach, test } from "node:test";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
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
  const beforeRequest = (payload: unknown) => runner.emitBeforeProviderRequest(payload);
  async function finish(stopReason: "stop" | "toolUse" | "error" | "aborted") {
    await runner.emitMessageEnd({ type: "message_end", message: {
      role: "assistant", timestamp: Date.now(), content: [], stopReason,
      provider: "test", api: "openai-responses", model: "test",
      usage: { input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    } });
  }
  return { manager, runner, compact, request, beforeRequest, finish };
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

test("moves Anthropic cache_control off the ephemeral reminder onto the previous persistent message", async () => {
  const { request, beforeRequest, compact, finish } = await fixture();
  await compact();
  const reminded = await request();
  const last = reminded.at(-1);
  const reminderText = last?.role === "custom" ? String(last.content) : "";
  assert.ok(reminderText.includes("t3-code/SKILL.md"));

  const marker = { type: "ephemeral", ttl: "1h" };
  // 1. Mid-task tool_result followed by reminder and trailing effort system message (Opus 5.6 shape).
  const effortPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: [{ type: "text", text: "Compaction summary" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] },
      { role: "user", content: [{ type: "text", text: reminderText, cache_control: marker }] },
      { role: "system", content: [], output_config: { effort: "medium" } },
    ],
  };
  const suppliedEffort = structuredClone(effortPayload);
  const shifted = await beforeRequest(suppliedEffort) as typeof effortPayload;
  assert.deepEqual(shifted.messages[2].content[0], {
    type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false, cache_control: marker,
  });
  assert.deepEqual(shifted.messages[3].content[0], { type: "text", text: reminderText });
  assert.deepEqual(shifted.messages[4], effortPayload.messages[4]);
  // Supplied payload object is not mutated in place (neither attachment nor removal).
  assert.deepEqual(suppliedEffort, effortPayload);

  // 2. Idle compaction with string user prompt and no effort suffix.
  const stringUserPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: "Compaction summary" },
      { role: "user", content: "Continue work" },
      { role: "user", content: [{ type: "text", text: reminderText, cache_control: marker }] },
    ],
  };
  const shiftedString = await beforeRequest(structuredClone(stringUserPayload)) as { messages: Array<Record<string, unknown>> };
  assert.deepEqual(shiftedString.messages[1], {
    role: "user", content: [{ type: "text", text: "Continue work", cache_control: marker }],
  });
  assert.deepEqual(shiftedString.messages[2], {
    role: "user", content: [{ type: "text", text: reminderText }],
  });

  // 3. Trailing mid-conversation system message after reminder (cache_control sits on trailing system).
  const trailingSystemPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: [{ type: "text", text: "Compaction summary" }] },
      { role: "user", content: [{ type: "text", text: reminderText }] },
      { role: "system", content: [{ type: "text", text: "Tool update", cache_control: marker }] },
      { role: "system", content: [], output_config: { effort: "medium" } },
    ],
  };
  const shiftedTrailing = await beforeRequest(structuredClone(trailingSystemPayload)) as typeof trailingSystemPayload;
  assert.deepEqual(shiftedTrailing.messages[0].content[0], {
    type: "text", text: "Compaction summary", cache_control: marker,
  });
  assert.deepEqual(shiftedTrailing.messages[2].content[0], { type: "text", text: "Tool update" });

  // 4. Skips uncacheable assistant thinking block and attaches to earlier cacheable block.
  const thinkingPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: [{ type: "text", text: "Compaction summary" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }] },
      { role: "user", content: [{ type: "text", text: reminderText, cache_control: marker }] },
    ],
  };
  const shiftedThinking = await beforeRequest(structuredClone(thinkingPayload)) as { messages: Array<{ content: Array<Record<string, unknown>> }> };
  assert.deepEqual(shiftedThinking.messages[0].content[0], {
    type: "text", text: "Compaction summary", cache_control: marker,
  });
  assert.equal("cache_control" in shiftedThinking.messages[1].content[0], false);
  assert.equal("cache_control" in shiftedThinking.messages[2].content[0], false);

  // 5. Does not duplicate cache_control if previous persistent block already has one.
  const alreadyCachedPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: [{ type: "text", text: "Compaction summary", cache_control: marker }] },
      { role: "user", content: [{ type: "text", text: reminderText, cache_control: marker }] },
    ],
  };
  const deduped = await beforeRequest(structuredClone(alreadyCachedPayload)) as typeof alreadyCachedPayload;
  assert.deepEqual(deduped.messages[0].content[0], {
    type: "text", text: "Compaction summary", cache_control: marker,
  });
  assert.deepEqual(deduped.messages[1].content[0], { type: "text", text: reminderText });

  // 6. Leaves payloads without cache_control (e.g. OpenAI Responses) or without reminder untouched.
  const responsesPayload = { model: "gpt-6", input: [{ role: "user", content: [{ type: "input_text", text: reminderText }] }] };
  assert.deepEqual(await beforeRequest(structuredClone(responsesPayload)), responsesPayload);
  const unrelatedPayload = {
    model: "claude-opus-5-6",
    messages: [
      { role: "user", content: [{ type: "text", text: "Summary" }] },
      { role: "user", content: [{ type: "text", text: "Normal message", cache_control: marker }] },
    ],
  };
  assert.deepEqual(await beforeRequest(structuredClone(unrelatedPayload)), unrelatedPayload);

  // 7. Leaves payload untouched when no cacheable persistent message precedes the reminder.
  const noCacheablePrefix = {
    model: "claude-opus-5-6",
    messages: [
      { role: "system", content: [], output_config: { effort: "medium" } },
      { role: "user", content: [{ type: "text", text: reminderText, cache_control: marker }] },
    ],
  };
  assert.deepEqual(await beforeRequest(structuredClone(noCacheablePrefix)), noCacheablePrefix);

  // 8. A failed attempt keeps the cache_control shift active on retry.
  await finish("error");
  await request();
  const retried = await beforeRequest(structuredClone(effortPayload)) as typeof effortPayload;
  assert.deepEqual(retried.messages[2].content[0], {
    type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false, cache_control: marker,
  });
  assert.deepEqual(retried.messages[3].content[0], { type: "text", text: reminderText });

  // 9. After the reminder is consumed, normal requests are untouched even if they repeat the text.
  await finish("toolUse");
  assert.deepEqual(await beforeRequest(structuredClone(effortPayload)), effortPayload);
});

test("real Pi Anthropic HTTP serialization keeps compacted prefix cacheable across rounds 1 and 2", async t => {
  type WireBlock = Record<string, unknown>;
  type WireMessage = { role: string; content: string | WireBlock[]; output_config?: unknown };
  const payloads: Array<{ messages: WireMessage[] }> = [];
  let round = 0;

  const samplePath = join(dir, "cache-sample.txt");
  writeFileSync(samplePath, "sample");

  const sendSse = (res: import("node:http").ServerResponse, body: { tool?: { id: string; path: string }; text?: string; inputTokens: number }) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("message_start", {
      type: "message_start",
      message: {
        id: `msg_${round}`, type: "message", role: "assistant", content: [],
        model: "claude-test", stop_reason: null, stop_sequence: null,
        usage: { input_tokens: body.inputTokens, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    if (body.tool) {
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: body.tool.id, name: "read", input: {} } });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: body.tool.path }) } });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 10 } });
    } else {
      send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: body.text ?? "ok" } });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
    }
    send("message_stop", { type: "message_stop" });
    res.end();
  };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      round++;
      payloads.push(JSON.parse(raw) as { messages: WireMessage[] });
      if (round === 1) sendSse(res, { text: "noted", inputTokens: 100 });
      else if (round === 2) sendSse(res, { tool: { id: "toolu_1", path: samplePath }, inputTokens: 100000 });
      else if (round === 3) sendSse(res, { tool: { id: "toolu_2", path: samplePath }, inputTokens: 500 });
      else sendSse(res, { text: "done", inputTokens: 500 });
    });
  });
  await new Promise<void>(resolveListen => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>(resolveClose => server.close(() => resolveClose())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const providerId = "test-anthropic";
  runtime.registerProvider(providerId, {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    apiKey: "test-api-key",
    models: [{
      id: "claude-test", name: "Claude Test", api: "anthropic-messages",
      reasoning: true, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 2048,
      compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
    }],
  });
  t.after(() => runtime.unregisterProvider(providerId));
  const model = runtime.getModel(providerId, "claude-test") as Model<"anthropic-messages"> | undefined;
  assert.ok(model);

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 },
    cacheWarming: "off", retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, additionalExtensionPaths: [extension],
    noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [pi => {
      pi.on("session_before_compact", ({ preparation }) => ({ compaction: {
        summary: "Continue checking cache-sample.txt", firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
      } }));
    }],
  });
  await resourceLoader.reload();
  resourceLoader.getExtensions().runtime.flagValues.set(flag, true);

  const manager = SessionManager.inMemory(dir);
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, model, modelRuntime: runtime, resourceLoader,
    settingsManager, sessionManager: manager, tools: ["read"], thinkingLevel: "medium",
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  await session.prompt("Earlier history");
  await session.prompt("Check cache-sample.txt");

  assert.equal(payloads.length, 4);
  const round1AfterCompact = payloads[2].messages;
  const round2AfterCompact = payloads[3].messages;
  const reminderIdx = round1AfterCompact.findIndex(m =>
    m.role === "user" && Array.isArray(m.content) && m.content.some(b => String(b.text ?? "").includes("t3-code/SKILL.md")));
  assert.ok(reminderIdx > 0);
  // Trailing effort system message follows the reminder on Opus-style models.
  assert.equal(round1AfterCompact.at(-1)?.role, "system");
  // Reminder itself must not carry cache_control.
  assert.equal(JSON.stringify(round1AfterCompact[reminderIdx]).includes("cache_control"), false);
  // The persistent tool_result message directly before the reminder carries the moved cache_control.
  const cachedMsg = round1AfterCompact[reminderIdx - 1];
  assert.equal(cachedMsg.role, "user");
  assert.ok(Array.isArray(cachedMsg.content));
  assert.equal(cachedMsg.content.at(-1)?.type, "tool_result");
  assert.ok(cachedMsg.content.at(-1)?.cache_control);
  // Exactly one cache_control marker across the conversation messages in round 1.
  const countMarkers = (msgs: WireMessage[]) => msgs.reduce((sum, m) =>
    sum + (Array.isArray(m.content) ? m.content.filter(b => "cache_control" in b).length : 0), 0);
  assert.equal(countMarkers(round1AfterCompact), 1);

  // Round 2 removes the reminder and preserves the exact cached prefix through reminderIdx - 1.
  assert.equal(JSON.stringify(round2AfterCompact).includes("t3-code/SKILL.md"), false);
  const stripMarkers = (msgs: WireMessage[]) => JSON.parse(JSON.stringify(msgs, (k, v) => (k === "cache_control" ? undefined : v)));
  assert.deepEqual(
    stripMarkers(round2AfterCompact.slice(0, reminderIdx)),
    stripMarkers(round1AfterCompact.slice(0, reminderIdx)),
  );
  assert.equal(countMarkers(round2AfterCompact), 1);
});
