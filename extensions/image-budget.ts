import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

const flag = "image-budget";
/** Base64 characters, which is what a request carries. */
const TARGET = 2_000_000;
const MIN_SAVING = 16_000_000;
const MIN_IMAGES = 3;
const PLACEHOLDER = "[Older image left out to keep requests small. If you still need it, read the file again or take a new screenshot.]";

type Messages = ContextEvent["messages"];

interface Slot {
  content: ToolResultMessage["content"];
  index: number;
  size: number;
}

/**
 * Replaces the oldest tool-result images with a short note, down to TARGET, once that saves at least MIN_SAVING.
 *
 * Trimming in batches matters: every change to earlier messages invalidates the prompt cache from there on. A limit on
 * the total would not ensure batches, because MIN_IMAGES large images can exceed it on their own. For the same reason
 * the result depends only on the transcript. It replays the decision for each past model call, so a call sends the same
 * prefix as the one before unless it trims itself. Images the model has not seen yet always stay, and so do images from
 * the user.
 */
export function trimImages(messages: Messages): void {
  const slots: Slot[] = [];
  let unseen = 0;
  const modelCall = () => {
    const minimum = Math.max(MIN_IMAGES, unseen);
    let kept = 0;
    let size = 0;
    for (const slot of slots.toReversed()) {
      size += slot.size;
      if (kept >= minimum && size > TARGET) break;
      kept += 1;
    }
    const older = slots.slice(0, slots.length - kept);
    if (older.reduce((sum, slot) => sum + slot.size, 0) >= MIN_SAVING) {
      for (const { content, index } of older) content[index] = { type: "text", text: PLACEHOLDER };
      slots.splice(0, older.length);
    }
    unseen = 0;
  };

  for (const message of messages) {
    if (message.role === "assistant") modelCall();
    if (message.role !== "toolResult") continue;
    message.content.forEach((block, index) => {
      if (block.type !== "image") return;
      slots.push({ content: message.content, index, size: block.data.length });
      unseen += 1;
    });
  }
  modelCall();
}

export default function imageBudget(pi: ExtensionAPI) {
  pi.registerFlag(flag, {
    type: "boolean",
    default: false,
    description: "Leave older tool-result images out of model requests once that saves 16 MB",
  });

  // Pi passes a copy, so the saved transcript keeps every image. Editing it in place also keeps system messages where
  // they are; returning a new list would move them and cost the cached prefix.
  pi.on("context", ({ messages }) => {
    if (pi.getFlag(flag) === true) trimImages(messages);
  });
}
