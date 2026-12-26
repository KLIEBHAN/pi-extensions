import { type ExtensionAPI, getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";

const flag = "t3-compaction-reminder";
const reminder = [
  "Automatischer Hinweis nach Compaction: Lies vor dem Weiterarbeiten mit read den Skill t3-code/SKILL.md erneut.",
  "Bei Code, Tests, Builds, Git, Commits oder PRs lies auch softwareentwicklung/SKILL.md erneut.",
  "Nutze die Pfade aus dem Skill-Katalog. In dieser ersten Runde nur diese Skills lesen, keine weiteren Aufrufe.",
].join(" ");

type JsonRecord = Record<string, unknown>;
const anthropicCacheableBlocks = new Set([
  "text", "image", "document", "tool_result", "tool_use", "tool_addition", "tool_removal",
]);

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReminderMessage(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "user") return false;
  if (message.content === reminder) return true;
  if (!Array.isArray(message.content) || message.content.length !== 1) return false;
  const block = message.content[0];
  return isRecord(block) && block.type === "text" && block.text === reminder;
}

function isCacheableBlock(block: unknown): block is JsonRecord {
  if (!isRecord(block) || typeof block.type !== "string") return false;
  if (block.type === "text") return typeof block.text === "string" && block.text.trim().length > 0;
  return anthropicCacheableBlocks.has(block.type);
}

function stripCacheControl(message: unknown): { message: JsonRecord; marker: JsonRecord } | undefined {
  if (!isRecord(message) || !Array.isArray(message.content)) return undefined;
  let marker: JsonRecord | undefined;
  let changed = false;
  const content = message.content.map((block) => {
    if (!isRecord(block) || !isRecord(block.cache_control)) return block;
    marker = block.cache_control;
    changed = true;
    const { cache_control: _, ...rest } = block;
    return rest;
  });
  return changed && marker ? { message: { ...message, content }, marker } : undefined;
}

function attachCacheControl(message: unknown, marker: JsonRecord): JsonRecord | "already" | undefined {
  if (!isRecord(message)) return undefined;
  const role = message.role;
  if (role !== "user" && role !== "assistant" && role !== "system" && role !== "tool") return undefined;
  if (typeof message.content === "string") {
    if (role === "system" || !message.content.trim().length) return undefined;
    return { ...message, content: [{ type: "text", text: message.content, cache_control: marker }] };
  }
  if (!Array.isArray(message.content)) return undefined;
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i];
    if (!isCacheableBlock(block)) continue;
    if (block.cache_control !== undefined) return "already";
    const content = message.content.slice();
    content[i] = { ...block, cache_control: marker };
    return { ...message, content };
  }
  return undefined;
}

// Pi places Anthropic's conversation cache_control on the last message, which would land
// on the ephemeral reminder and invalidate the compacted prefix once the reminder disappears.
function moveCacheControlBeforeReminder(payload: unknown): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
  const messages = payload.messages;
  let reminderIndex = messages.length - 1;
  while (reminderIndex >= 0 && isRecord(messages[reminderIndex]) && messages[reminderIndex].role === "system") {
    reminderIndex--;
  }
  if (reminderIndex <= 0 || !isReminderMessage(messages[reminderIndex])) return undefined;

  const stripped: Array<[number, JsonRecord]> = [];
  let marker: JsonRecord | undefined;
  for (let i = messages.length - 1; i >= reminderIndex; i--) {
    const result = stripCacheControl(messages[i]);
    if (!result) continue;
    stripped.push([i, result.message]);
    marker ??= result.marker;
  }
  if (!marker) return undefined;

  for (let i = reminderIndex - 1; i >= 0; i--) {
    const attached = attachCacheControl(messages[i], marker);
    if (!attached) continue;
    const nextMessages = messages.slice();
    for (const [index, message] of stripped) nextMessages[index] = message;
    if (attached !== "already") nextMessages[i] = attached;
    return { ...payload, messages: nextMessages };
  }
  return undefined;
}

export default function t3CompactionReminder(pi: ExtensionAPI) {
  pi.registerFlag(flag, {
    type: "boolean",
    default: false,
    description: "Remind T3 agents to reread required skills on the first request after compaction",
  });

  const pending = new Set<string>();
  let inFlight: string | undefined;
  pi.on("session_start", () => {
    pending.clear();
    inFlight = undefined;
  });
  pi.on("session_compact", (_, ctx) => {
    if (pi.getFlag(flag) !== true || !process.env.T3CODE_THREAD_ID?.trim()) return;
    // Pi can report the first entry with the same summary text. Use the actual branch tip.
    const latest = getLatestCompactionEntry(ctx.sessionManager.getBranch());
    if (latest) pending.add(latest.id);
  });

  // Automatic compaction may resume between tool rounds without before_agent_start.
  // Only modify the outgoing copy. Never enqueue a turn or persist the reminder.
  pi.on("context_with_system", ({ messages }, ctx) => {
    inFlight = undefined;
    if (!pending.size) return;
    const latest = getLatestCompactionEntry(ctx.sessionManager.getBranch());
    if (!latest || !pending.has(latest.id)) return;
    inFlight = latest.id;
    messages.push({
      role: "custom", customType: flag, display: false, content: reminder, timestamp: Date.now(),
    });
  });

  pi.on("before_provider_request", ({ payload }) => {
    if (!inFlight) return;
    return moveCacheControlBeforeReminder(payload);
  });

  // A retry builds a fresh context. Consume only the reminder sent on this attempt.
  pi.on("message_end", ({ message }) => {
    if (!inFlight || message.role !== "assistant") return;
    if (message.stopReason === "stop" || message.stopReason === "toolUse") pending.delete(inFlight);
    inFlight = undefined;
  });
}
