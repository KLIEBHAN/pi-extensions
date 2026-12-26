import { type ExtensionAPI, getLatestCompactionEntry } from "@earendil-works/pi-coding-agent";

const flag = "t3-compaction-reminder";
const reminder = [
  "Automatischer Hinweis nach Compaction: Lies vor dem Weiterarbeiten mit read den Skill t3-code/SKILL.md erneut.",
  "Bei Code, Tests, Builds, Git, Commits oder PRs lies auch softwareentwicklung/SKILL.md erneut.",
  "Nutze die Pfade aus dem Skill-Katalog. In dieser ersten Runde nur diese Skills lesen, keine weiteren Aufrufe.",
].join(" ");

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

  // A retry builds a fresh context. Consume only the reminder sent on this attempt.
  pi.on("message_end", ({ message }) => {
    if (!inFlight || message.role !== "assistant") return;
    if (message.stopReason === "stop" || message.stopReason === "toolUse") pending.delete(inFlight);
    inFlight = undefined;
  });
}
