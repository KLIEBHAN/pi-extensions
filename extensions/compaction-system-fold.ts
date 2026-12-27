// Temporary workaround for https://github.com/earendil-works/pi/issues/13758:
// remove once Pi folds prompt/tool updates directly into compaction.systemMessage.
import { getCurrentSystemMessage, type SystemMessage, type Tool } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  getLatestCompactionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const flag = "compaction-system-fold";

function findPreAssistantPostCompactionSystems(branch: readonly SessionEntry[]): SystemMessage[] {
  const latest = getLatestCompactionEntry(branch as SessionEntry[]);
  if (!latest) return [];
  const compactionIndex = branch.findIndex((entry) => entry.id === latest.id);
  if (compactionIndex < 0) return [];

  const updates: SystemMessage[] = [];
  for (let i = compactionIndex + 1; i < branch.length; i++) {
    const entry = branch[i]!;
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant") {
      if (entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") break;
      continue;
    }
    if (entry.message.role === "system") {
      updates.push(entry.message);
    }
  }
  return updates;
}

function sameSystemIdentity(candidate: SystemMessage, expected: SystemMessage): boolean {
  if (candidate === expected) return true;
  if (candidate.timestamp !== expected.timestamp) return false;
  const a = candidate.content ?? "";
  const b = expected.content ?? "";
  if (a === b) return true;
  if (typeof a === "string" || typeof b === "string") return false;
  return a.length === b.length && a.every((block, idx) => block.type === b[idx]?.type && block.text === b[idx]?.text);
}

function collectKeptToolCallNames(messages: readonly unknown[], endIndexExclusive: number): Set<string> {
  const names = new Set<string>();
  for (let i = 2; i < endIndexExclusive; i++) {
    const msg = messages[i];
    if (typeof msg !== "object" || msg === null) continue;
    const record = msg as { role?: unknown; content?: unknown };
    if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
    for (const block of record.content) {
      if (typeof block !== "object" || block === null) continue;
      const candidate = block as { type?: unknown; name?: unknown };
      if (candidate.type === "toolCall" && typeof candidate.name === "string") {
        names.add(candidate.name);
      }
    }
  }
  return names;
}

export default function compactionSystemFold(pi: ExtensionAPI) {
  pi.registerFlag(flag, {
    type: "boolean",
    default: false,
    description: "Fold immediate post-compaction system updates into the leading system message",
  });

  // Pure outgoing projection: never mutate the persisted session transcript.
  pi.on("context_with_system", ({ messages }, ctx) => {
    if (pi.getFlag(flag) !== true) return;
    if (messages.length < 3) return;
    const head = messages[0];
    if (!head || head.role !== "system" || messages[1]?.role !== "compactionSummary") return;

    const expected = findPreAssistantPostCompactionSystems(ctx.sessionManager.getBranch());
    if (expected.length === 0) return;

    const foldIndices: number[] = [];
    let matched = 0;
    for (let i = 2; i < messages.length && matched < expected.length; i++) {
      const msg = messages[i];
      if (msg?.role === "system" && sameSystemIdentity(msg, expected[matched]!)) {
        foldIndices.push(i);
        matched++;
      }
    }
    if (foldIndices.length === 0) return;

    const toFold = foldIndices.map((idx) => messages[idx] as SystemMessage);
    const merged = getCurrentSystemMessage([head, ...toFold]);
    if (!merged) return;

    // If a purely removed tool was called in the kept turns before the fold point, keep its
    // declaration on the leading message and leave only the minimal removal marker in place.
    const lastFoldIndex = foldIndices[foldIndices.length - 1]!;
    const keptToolCalls = collectKeptToolCallNames(messages, lastFoldIndex);
    const declaredByName = new Map<string, Tool>();
    for (const msg of [head, ...toFold]) {
      for (const tool of msg.toolsAdded ?? []) declaredByName.set(tool.name, tool);
    }
    const mergedToolNames = new Set((merged.toolsAdded ?? []).map((t) => t.name));
    const referencedRemovals: Tool[] = [];
    for (const [name, tool] of declaredByName) {
      if (!mergedToolNames.has(name) && keptToolCalls.has(name)) {
        referencedRemovals.push(tool);
      }
    }

    const nextHead: SystemMessage = referencedRemovals.length > 0
      ? { ...merged, toolsAdded: [...(merged.toolsAdded ?? []), ...referencedRemovals] }
      : merged;
    const removalStub: SystemMessage | undefined = referencedRemovals.length > 0
      ? {
          role: "system",
          content: "",
          toolsRemoved: referencedRemovals.map(({ name }) => ({ name })),
          timestamp: toFold[toFold.length - 1]!.timestamp,
        }
      : undefined;

    const foldSet = new Set(foldIndices);
    const nextMessages = [nextHead, ...messages.slice(1).flatMap((msg, offset) => {
      const idx = offset + 1;
      if (!foldSet.has(idx)) return [msg];
      return removalStub && idx === lastFoldIndex ? [removalStub] : [];
    })];
    return { messages: nextMessages };
  });
}
