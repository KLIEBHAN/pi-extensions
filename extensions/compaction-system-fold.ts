// Temporary workaround for https://github.com/earendil-works/pi/issues/13758:
// remove once Pi folds prompt/tool updates directly into compaction.systemMessage.
import {
  declarationsEqual,
  getCurrentSystemMessage,
  type SystemMessage,
  type Tool,
} from "@earendil-works/pi-ai";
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

function sameSystemContent(a: SystemMessage["content"], b: SystemMessage["content"]): boolean {
  const left = a ?? "";
  const right = b ?? "";
  if (left === right) return true;
  if (typeof left === "string" || typeof right === "string") return false;
  return left.length === right.length
    && left.every((block, idx) => block.type === right[idx]?.type && block.text === right[idx]?.text);
}

function sameSystemIdentity(candidate: SystemMessage, expected: SystemMessage): boolean {
  if (candidate === expected) return true;
  if (candidate.timestamp !== expected.timestamp) return false;
  if (!sameSystemContent(candidate.content, expected.content)) return false;

  const aSections = candidate.sections ?? {};
  const bSections = expected.sections ?? {};
  const aKeys = Object.keys(aSections);
  if (aKeys.length !== Object.keys(bSections).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bSections, key)) return false;
    const av = aSections[key];
    const bv = bSections[key];
    if (key === "skills") {
      // Allow compact-skill-catalog to rewrite a non-null skills section string.
      if ((av === null) !== (bv === null)) return false;
    } else if (av !== bv) {
      return false;
    }
  }

  const aAdded = candidate.toolsAdded ?? [];
  const bAdded = expected.toolsAdded ?? [];
  if (aAdded.length !== bAdded.length) return false;
  if (!aAdded.every((tool, idx) => declarationsEqual(tool, bAdded[idx]!))) return false;

  const aRemoved = candidate.toolsRemoved ?? [];
  const bRemoved = expected.toolsRemoved ?? [];
  if (aRemoved.length !== bRemoved.length) return false;
  return aRemoved.every((ref, idx) => ref.name === bRemoved[idx]?.name);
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
      if (msg?.role !== "system") continue;
      // Treat any unmatched system message as a fold barrier so replay order never reverses.
      if (!sameSystemIdentity(msg, expected[matched]!)) break;
      foldIndices.push(i);
      matched++;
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
    // Do not empty a non-empty leading tool list: Anthropic's serializer requires at least one
    // leading tool declaration to keep subsequent mid-conversation tool additions inline.
    if ((head.toolsAdded?.length ?? 0) > 0 && (nextHead.toolsAdded?.length ?? 0) === 0) return;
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
