import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, beforeEach, test } from "node:test";
import { Type } from "typebox";
import type { AssistantMessage, SystemMessage, Tool } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ExtensionRunner,
  formatSkillsForPrompt,
  getLatestCompactionEntry,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { startMockAnthropicProvider, type WireMessage } from "./helpers/anthropic-mock.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-compaction-fold-"));
const foldExtension = resolve("extensions/compaction-system-fold.ts");
const reminderExtension = resolve("extensions/t3-compaction-reminder.ts");
const catalogExtension = resolve("extensions/compact-skill-catalog.ts");
const flag = "compaction-system-fold";
const originalThread = process.env.T3CODE_THREAD_ID;

beforeEach(() => {
  process.env.T3CODE_THREAD_ID = "test-thread";
});
after(() => {
  if (originalThread === undefined) delete process.env.T3CODE_THREAD_ID;
  else process.env.T3CODE_THREAD_ID = originalThread;
  rmSync(dir, { recursive: true, force: true });
});

const runtime = await ModelRuntime.create({
  authPath: join(dir, "auth.json"),
  modelsPath: null,
  modelsStorePath: join(dir, "models"),
  refreshOnCreate: false,
});

function makeTool(name: string, description: string): Tool {
  return {
    name,
    description,
    parameters: Type.Object({ value: Type.Optional(Type.String()) }),
  };
}

function makeAssistant(
  timestamp: number,
  stopReason: AssistantMessage["stopReason"],
  content: AssistantMessage["content"] = [{ type: "text", text: "ok" }],
): AssistantMessage {
  return {
    role: "assistant",
    timestamp,
    content,
    stopReason,
    provider: "test",
    api: "anthropic-messages",
    model: "claude-test",
    usage: {
      input: 10,
      output: 5,
      totalTokens: 15,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

async function createFixture(
  enabled = true,
  extensionPaths: string[] = [foldExtension],
  extraFlags: Record<string, boolean> = {},
) {
  const loaded = await discoverAndLoadExtensions(extensionPaths, dir, dir);
  assert.deepEqual(loaded.errors, []);
  if (enabled) loaded.runtime.flagValues.set(flag, true);
  for (const [k, v] of Object.entries(extraFlags)) loaded.runtime.flagValues.set(k, v);
  const manager = SessionManager.inMemory(dir);
  const runner = new ExtensionRunner(
    loaded.extensions,
    loaded.runtime,
    dir,
    manager,
    new ModelRegistry(runtime),
  );
  return { manager, runner, runtime: loaded.runtime };
}

test("off by default and no-op without compaction or without post-compaction system updates", async () => {
  const initialSystem: SystemMessage = {
    role: "system",
    content: "",
    sections: { preamble: "Base", skills: "<skills>\nold\n</skills>" },
    toolsAdded: [makeTool("read", "read v1")],
    timestamp: 1,
  };
  const updateSystem: SystemMessage = {
    role: "system",
    content: "",
    sections: { skills: "<skills>\nnew\n</skills>" },
    timestamp: 10,
  };

  // Disabled by default
  const off = await createFixture(false);
  off.manager.appendMessage(initialSystem);
  off.manager.appendMessage({ role: "user", content: "hi", timestamp: 2 });
  off.manager.appendMessage(makeAssistant(3, "stop"));
  off.manager.appendCompaction("Summary", null, 5000);
  off.manager.appendMessage(updateSystem);
  off.manager.appendMessage({ role: "user", content: "resume", timestamp: 11 });
  const offSaved = off.manager.buildSessionProjection().messages;
  assert.deepEqual(await off.runner.emitContext(offSaved), offSaved);

  // Enabled, but no compaction yet
  const uncompacted = await createFixture(true);
  uncompacted.manager.appendMessage(initialSystem);
  uncompacted.manager.appendMessage({ role: "user", content: "hi", timestamp: 2 });
  uncompacted.manager.appendMessage(updateSystem);
  const uncompactedSaved = uncompacted.manager.buildSessionProjection().messages;
  assert.deepEqual(await uncompacted.runner.emitContext(uncompactedSaved), uncompactedSaved);

  // Enabled, compacted, but no post-compaction system update (92% warm-cache case)
  const unchanged = await createFixture(true);
  unchanged.manager.appendMessage(initialSystem);
  unchanged.manager.appendMessage({ role: "user", content: "hi", timestamp: 2 });
  unchanged.manager.appendMessage(makeAssistant(3, "stop"));
  unchanged.manager.appendCompaction("Summary", null, 5000);
  unchanged.manager.appendMessage({ role: "user", content: "resume", timestamp: 11 });
  const unchangedSaved = unchanged.manager.buildSessionProjection().messages;
  assert.deepEqual(await unchanged.runner.emitContext(unchangedSaved), unchangedSaved);
});

test("folds immediate post-compaction sections and tool redefinitions, stays stable across turns/restarts, and preserves later updates", async () => {
  const { manager, runner } = await createFixture(true);
  const readV1 = makeTool("read", "read v1");
  const mcpV1 = makeTool("mcp_demo", "old schema");
  const mcpV2 = makeTool("mcp_demo", "new schema");
  const laterTool = makeTool("dynamic_tool", "loaded via tool_search later");

  manager.appendMessage({
    role: "system",
    content: "",
    sections: {
      preamble: "Base",
      skills: "<skills>\nold-skills\n</skills>",
      obsolete: "<obsolete>\ndrop me\n</obsolete>",
    },
    toolsAdded: [readV1, mcpV1],
    timestamp: 100,
  });
  const keptUserId = manager.appendMessage({ role: "user", content: "earlier turn", timestamp: 101 });
  manager.appendMessage(makeAssistant(102, "stop"));
  manager.appendCompaction("Compacted summary", keptUserId, 500_000);

  // Immediate post-compaction system delta (sections + same-name tool redefinition + section removal)
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { skills: "<skills>\nnew-skills\n</skills>", obsolete: null },
    toolsRemoved: [{ name: "mcp_demo" }],
    toolsAdded: [mcpV2],
    timestamp: 200,
  });
  manager.appendMessage({ role: "user", content: "scheduled task", timestamp: 201 });

  // Round 1: folded cleanly without mutating the saved projection
  const r1Input = manager.buildSessionProjection().messages;
  const r1Snapshot = structuredClone(r1Input);
  const r1Out = await runner.emitContext(r1Input);
  assert.deepEqual(r1Input, r1Snapshot);
  assert.equal(r1Out.filter((m) => m.role === "system").length, 1);
  const r1Head = r1Out[0] as SystemMessage;
  assert.equal(r1Head.role, "system");
  assert.deepEqual(r1Head.sections, {
    preamble: "Base",
    skills: "<skills>\nnew-skills\n</skills>",
  });
  assert.deepEqual(
    r1Head.toolsAdded?.map((t) => [t.name, t.description]),
    [["read", "read v1"], ["mcp_demo", "new schema"]],
  );

  // Round 1 error retry + a second pre-assistant system update also fold cleanly
  manager.appendMessage(makeAssistant(202, "error", []));
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { docs: "<docs>\nadded on retry\n</docs>" },
    timestamp: 203,
  });
  const r1RetryOut = await runner.emitContext(manager.buildSessionProjection().messages);
  assert.equal(r1RetryOut.filter((m) => m.role === "system").length, 1);
  assert.equal((r1RetryOut[0] as SystemMessage).sections?.docs, "<docs>\nadded on retry\n</docs>");

  // Round 2 (after first completed assistant reply) keeps the EXACT same leading system message
  manager.appendMessage(makeAssistant(204, "toolUse", [
    { type: "toolCall", id: "c1", name: "read", arguments: {} },
  ]));
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    content: [{ type: "text", text: "skill text" }],
    isError: false,
    timestamp: 205,
  });
  const r2Out = await runner.emitContext(manager.buildSessionProjection().messages);
  assert.deepEqual(r2Out[0], r1RetryOut[0]);
  assert.equal(r2Out.filter((m) => m.role === "system").length, 1);

  // Round 3: later mid-conversation system update (after first completed assistant reply) MUST NOT fold
  manager.appendMessage({
    role: "system",
    content: "",
    toolsAdded: [laterTool],
    timestamp: 206,
  });
  const r3Out = await runner.emitContext(manager.buildSessionProjection().messages);
  assert.deepEqual(r3Out[0], r1RetryOut[0]);
  const laterSystems = r3Out.slice(1).filter((m) => m.role === "system") as SystemMessage[];
  assert.equal(laterSystems.length, 1);
  assert.deepEqual(laterSystems[0]!.toolsAdded?.map((t) => t.name), ["dynamic_tool"]);

  // Fresh ExtensionRunner (simulating Pi process restart / reload) produces byte-identical output
  const reloaded = await discoverAndLoadExtensions([foldExtension], dir, dir);
  reloaded.runtime.flagValues.set(flag, true);
  const reloadedRunner = new ExtensionRunner(
    reloaded.extensions,
    reloaded.runtime,
    dir,
    manager,
    new ModelRegistry(runtime),
  );
  assert.deepEqual(await reloadedRunner.emitContext(manager.buildSessionProjection().messages), r3Out);
});

test("keeps declaration and minimal removal stub when a purely removed tool appears in kept pre-compaction toolCalls", async () => {
  const { manager, runner } = await createFixture(true);
  const keptTool = makeTool("read", "read v1");
  const removedUsedTool = makeTool("legacy_used", "called before compaction");
  const removedUnusedTool = makeTool("legacy_unused", "never called in kept turns");

  manager.appendMessage({
    role: "system",
    content: "",
    sections: { preamble: "Base", skills: "<skills>\nold\n</skills>" },
    toolsAdded: [keptTool, removedUsedTool, removedUnusedTool],
    timestamp: 10,
  });
  const keptAsstId = manager.appendMessage(makeAssistant(11, "toolUse", [
    { type: "toolCall", id: "tc_1", name: "legacy_used", arguments: {} },
  ]));
  manager.appendMessage({
    role: "toolResult",
    toolCallId: "tc_1",
    toolName: "legacy_used",
    content: [{ type: "text", text: "old result" }],
    isError: false,
    timestamp: 12,
  });
  manager.appendMessage(makeAssistant(13, "stop"));
  manager.appendCompaction("Summary", keptAsstId, 200_000);

  manager.appendMessage({
    role: "system",
    content: "",
    sections: { skills: "<skills>\nnew\n</skills>" },
    toolsRemoved: [{ name: "legacy_used" }, { name: "legacy_unused" }],
    timestamp: 20,
  });
  manager.appendMessage({ role: "user", content: "continue", timestamp: 21 });

  const out = await runner.emitContext(manager.buildSessionProjection().messages);
  const head = out[0] as SystemMessage;
  assert.equal(head.sections?.skills, "<skills>\nnew\n</skills>");
  // Unused removed tool is dropped from leading tools; historically called removed tool stays declared.
  assert.deepEqual(head.toolsAdded?.map((t) => t.name), ["read", "legacy_used"]);

  // Minimal stub removes only the historically called tool and carries no duplicated sections.
  const midSystems = out.slice(1).filter((m) => m.role === "system") as SystemMessage[];
  assert.equal(midSystems.length, 1);
  assert.equal(midSystems[0]!.sections, undefined);
  assert.equal(midSystems[0]!.toolsAdded, undefined);
  assert.deepEqual(midSystems[0]!.toolsRemoved, [{ name: "legacy_used" }]);
});

test("only folds updates after the latest compaction and respects synthetic system messages as replay barriers", async () => {
  const { manager, runner } = await createFixture(true);
  const legacyTool = makeTool("legacy", "legacy v1");
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { preamble: "Base", s: "v1" },
    toolsAdded: [makeTool("read", "read v1"), legacyTool],
    timestamp: 10,
  });
  manager.appendMessage({ role: "user", content: "turn 1", timestamp: 11 });
  manager.appendMessage(makeAssistant(12, "stop"));
  manager.appendCompaction("First summary", null, 100_000);
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { s: "v2" },
    timestamp: 20,
  });
  manager.appendMessage({ role: "user", content: "turn 2", timestamp: 21 });
  manager.appendMessage(makeAssistant(22, "stop"));
  manager.appendCompaction("Second summary", null, 200_000);
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { s: "v3" },
    toolsRemoved: [{ name: "legacy" }],
    timestamp: 30,
  });
  manager.appendMessage({ role: "user", content: "turn 3", timestamp: 31 });

  const saved = manager.buildSessionProjection().messages;

  // 1. A synthetic system message AFTER the saved update leaves the synthetic message intact while folding the saved update.
  const trailingSynthetic: SystemMessage = {
    role: "system",
    content: "Injected after saved update",
    timestamp: 30,
  };
  const withTrailing = [...saved, trailingSynthetic];
  const outTrailing = await runner.emitContext(withTrailing);
  assert.equal((outTrailing[0] as SystemMessage).sections?.s, "v3");
  assert.deepEqual(
    outTrailing.slice(1).filter((m) => m.role === "system"),
    [trailingSynthetic],
  );

  // 2. A synthetic system message BEFORE the saved update (even with matching timestamp and empty content)
  // acts as a fold barrier so replay order never reverses.
  const leadingSyntheticSameTs: SystemMessage = {
    role: "system",
    content: "",
    sections: { s: "synthetic", injected: "keep" },
    toolsAdded: [legacyTool],
    timestamp: 30,
  };
  const withLeading = [...saved.slice(0, 2), leadingSyntheticSameTs, ...saved.slice(2)];
  const outLeading = await runner.emitContext(withLeading);
  assert.deepEqual(outLeading, withLeading);
});

test("skips folding when the update removes all initial tools so native inline tool changes stay enabled", async () => {
  const { manager, runner } = await createFixture(true);
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { preamble: "Base", s: "v1" },
    toolsAdded: [makeTool("read", "read v1")],
    timestamp: 10,
  });
  manager.appendMessage({ role: "user", content: "hi", timestamp: 11 });
  manager.appendMessage(makeAssistant(12, "stop"));
  manager.appendCompaction("Summary", null, 100_000);
  manager.appendMessage({
    role: "system",
    content: "",
    sections: { s: "v2" },
    toolsRemoved: [{ name: "read" }],
    timestamp: 20,
  });
  manager.appendMessage({ role: "user", content: "resume", timestamp: 21 });

  const saved = manager.buildSessionProjection().messages;
  const out = await runner.emitContext(saved);
  assert.deepEqual(out, saved);
  assert.deepEqual((out[0] as SystemMessage).toolsAdded?.map((t) => t.name), ["read"]);
});

test("commutes with compact-skill-catalog in both extension load orders", async () => {
  const skillRoot = join(dir, "skills");
  for (const name of ["alpha-skill", "beta-skill"]) {
    mkdirSync(join(skillRoot, name), { recursive: true });
    writeFileSync(join(skillRoot, name, "SKILL.md"), `---\nname: ${name}\ndescription: Desc ${name}\n---\n# ${name}\n`);
  }
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.inMemory(),
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalSkillPaths: [skillRoot],
  });
  await loader.reload();
  const skills = loader.getSkills().skills;
  assert.equal(skills.length, 2);

  const nativeSkillsSection = `<skills>\n${formatSkillsForPrompt(skills, "read").trim()}\n</skills>`;
  const outputs: SystemMessage[] = [];
  for (const order of [[catalogExtension, foldExtension], [foldExtension, catalogExtension]]) {
    const fx = await createFixture(true, order, { "compact-skill-catalog": true });
    await fx.runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "resume" },
      { cwd: dir, skills, sections: {} },
    );

    fx.manager.appendMessage({
      role: "system",
      content: "",
      sections: { preamble: "Base", skills: "<skills>\nstale-catalog\n</skills>" },
      toolsAdded: [makeTool("read", "read v1")],
      timestamp: 1,
    });
    fx.manager.appendMessage({ role: "user", content: "hi", timestamp: 2 });
    fx.manager.appendMessage(makeAssistant(3, "stop"));
    fx.manager.appendCompaction("Summary", null, 50_000);
    fx.manager.appendMessage({
      role: "system",
      content: "",
      sections: { skills: nativeSkillsSection },
      timestamp: 10,
    });
    fx.manager.appendMessage({ role: "user", content: "resume", timestamp: 11 });

    const out = await fx.runner.emitContext(fx.manager.buildSessionProjection().messages);
    assert.equal(out.filter((m) => m.role === "system").length, 1);
    const head = out[0] as SystemMessage;
    assert.ok((head.sections?.skills ?? "").includes(join(skillRoot, "{name}", "SKILL.md")));
    assert.doesNotMatch(head.sections?.skills ?? "", /<location>/);
    outputs.push(head);
  }
  const [{ timestamp: _t0, ...first }, { timestamp: _t1, ...second }] = outputs;
  assert.deepEqual(first, second);
});

test("real Pi Anthropic HTTP serialization folds post-compaction system/tool updates and preserves round-1-to-round-2 cache prefix with reminder", async (t) => {
  const samplePath = join(dir, "fold-sample.txt");
  writeFileSync(samplePath, "sample content");
  const { model, payloads } = await startMockAnthropicProvider(t, runtime, {
    providerId: "test-anthropic-fold",
    compat: {
      forceAdaptiveThinking: true,
      supportsMidConvoEffort: true,
      supportsMidConvoSystemMessages: true,
      supportsMidConvoToolChanges: true,
    },
    replyForRound: (round) => {
      if (round === 1) return { text: "noted", inputTokens: 99_500 };
      if (round === 2) return { tool: { id: "toolu_1", path: samplePath }, inputTokens: 1000 };
      return { text: "done", inputTokens: 1000 };
    },
  });

  let sectionVersion = "V1-OLD-SECTION";
  let toolDescription = "demo tool v1";
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 1 },
    cacheWarming: "off",
    retry: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    additionalExtensionPaths: [foldExtension, reminderExtension],
    noContextFiles: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [
      (pi) => {
        pi.registerTool({
          name: "demo_mcp",
          label: "Demo MCP",
          description: toolDescription,
          parameters: Type.Object({ q: Type.Optional(Type.String()) }),
          async execute() {
            return { content: [{ type: "text", text: "ok" }], details: {} };
          },
        });
        pi.on("before_agent_start", ({ systemPromptOptions }) => {
          if (systemPromptOptions?.sections) {
            systemPromptOptions.sections.custom_orch = sectionVersion;
          }
          // Simulate MCP tool redefinition on resume right after compaction.
          if (toolDescription !== "demo tool v1") {
            pi.registerTool({
              name: "demo_mcp",
              label: "Demo MCP",
              description: toolDescription,
              parameters: Type.Object({ q: Type.Optional(Type.String()) }),
              async execute() {
                return { content: [{ type: "text", text: "ok" }], details: {} };
              },
            });
          }
        });
        pi.on("session_before_compact", ({ preparation }) => ({
          compaction: {
            summary: "Resumed session summary",
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
          },
        }));
      },
    ],
  });
  await resourceLoader.reload();
  const flags = resourceLoader.getExtensions().runtime.flagValues;
  flags.set(flag, true);
  flags.set("t3-compaction-reminder", true);

  const manager = SessionManager.inMemory(dir);
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    model,
    modelRuntime: runtime,
    resourceLoader,
    settingsManager,
    sessionManager: manager,
    tools: ["read", "demo_mcp"],
    thinkingLevel: "medium",
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});

  // Turn 1 fills context past compaction threshold with V1 prompt & tool schema.
  await session.prompt("Initial work");
  assert.equal(payloads.length, 1);
  assert.match(JSON.stringify(payloads[0]!.system), /V1-OLD-SECTION/);
  assert.equal(payloads[0]!.tools?.find((x) => x.name === "demo_mcp")?.description, "demo tool v1");

  // Simulate days-later resume where system prompt section & MCP tool schema changed before turn 2.
  sectionVersion = "V2-UPDATED-SECTION";
  toolDescription = "demo tool v2";
  await session.prompt("Scheduled resume prompt");

  // Round 2 = first request after compaction (with reminder); Round 3 = after toolResult.
  assert.equal(payloads.length, 3);
  const r1 = payloads[1]!;
  const r2 = payloads[2]!;

  // Top-level system & tools carry V2 cleanly (no stale V1 left behind).
  assert.match(JSON.stringify(r1.system), /V2-UPDATED-SECTION/);
  assert.doesNotMatch(JSON.stringify(r1.system), /V1-OLD-SECTION/);
  assert.equal(r1.tools?.find((x) => x.name === "demo_mcp")?.description, "demo tool v2");

  // No non-empty mid-conversation system update exists in messages (only effort markers).
  const nonEmptyMidSystems = (msgs: WireMessage[]) =>
    msgs.filter((m) => m.role === "system" && Array.isArray(m.content) && m.content.length > 0);
  assert.deepEqual(nonEmptyMidSystems(r1.messages), []);
  assert.deepEqual(nonEmptyMidSystems(r2.messages), []);

  // Reminder sits at r1.messages[-2] (before effort), uncached; breakpoint sits on message before it.
  const reminderIdx = r1.messages.findIndex(
    (m) => m.role === "user" && Array.isArray(m.content)
      && m.content.some((b) => String(b.text ?? "").includes("t3-code/SKILL.md")),
  );
  assert.ok(reminderIdx > 0);
  assert.equal(JSON.stringify(r1.messages[reminderIdx]).includes("cache_control"), false);
  assert.equal(JSON.stringify(r1.messages[reminderIdx - 1]).includes("cache_control"), true);

  // Verify upstream bug #13758 actually fired in the persisted transcript and stayed untouched:
  // compaction snapshotted V1 and Pi appended a post-compaction system update carrying V2.
  const branch = manager.getBranch();
  const compaction = getLatestCompactionEntry(branch);
  assert.ok(compaction?.systemMessage);
  assert.equal(compaction.systemMessage.sections?.custom_orch, "<custom_orch>\nV1-OLD-SECTION\n</custom_orch>");
  assert.equal(
    compaction.systemMessage.toolsAdded?.find((x) => x.name === "demo_mcp")?.description,
    "demo tool v1",
  );
  const compactionIdx = branch.findIndex((entry) => entry.id === compaction.id);
  const persistedPostCompactionSystems = branch
    .slice(compactionIdx + 1)
    .filter((entry) => entry.type === "message" && entry.message.role === "system")
    .map((entry) => (entry.type === "message" ? (entry.message as SystemMessage) : undefined))
    .filter((m): m is SystemMessage => m !== undefined);
  assert.equal(persistedPostCompactionSystems.length, 1);
  assert.equal(
    persistedPostCompactionSystems[0]!.sections?.custom_orch,
    "<custom_orch>\nV2-UPDATED-SECTION\n</custom_orch>",
  );
  assert.equal(
    persistedPostCompactionSystems[0]!.toolsAdded?.find((x) => x.name === "demo_mcp")?.description,
    "demo tool v2",
  );

  // Round 2 keeps byte-identical system, tools, and cached conversation prefix through reminderIdx - 1.
  assert.deepEqual(r2.system, r1.system);
  assert.deepEqual(r2.tools, r1.tools);
  const stripMarkers = (v: unknown) =>
    JSON.parse(JSON.stringify(v, (k, val) => (k === "cache_control" ? undefined : val)));
  assert.deepEqual(
    stripMarkers(r2.messages.slice(0, reminderIdx)),
    stripMarkers(r1.messages.slice(0, reminderIdx)),
  );
});
