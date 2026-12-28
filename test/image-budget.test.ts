import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import {
  discoverAndLoadExtensions, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager,
} from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pi-image-budget-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const loaded = await discoverAndLoadExtensions([resolve("extensions/image-budget.ts")], dir, dir);
assert.deepEqual(loaded.errors, []);
const registry = new ModelRegistry(await ModelRuntime.create({
  authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models"), refreshOnCreate: false,
}));
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, SessionManager.inMemory(dir), registry);

type Message = Parameters<ExtensionRunner["emitContext"]>[0][number];
const image = (id: string, mb: number) => ({ type: "image" as const, data: id.padEnd(mb * 1_000_000, "x"), mimeType: "image/png" });
const system = (id: string) => ({ role: "system", content: id, timestamp: 0 }) as unknown as Message;
const user = (...images: ReturnType<typeof image>[]) => ({ role: "user", content: [{ type: "text", text: "hi" }, ...images], timestamp: 0 }) as Message;
const assistant = () => ({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 0 }) as unknown as Message;
const tool = (...images: ReturnType<typeof image>[]) => ({
  role: "toolResult", toolCallId: "1", toolName: "read", isError: false, timestamp: 0, content: [{ type: "text", text: "shot" }, ...images],
}) as Message;
/** One screenshot per model call. */
const steps = (count: number, mb: number, from = 0) =>
  Array.from({ length: count }, (_, i) => [assistant(), tool(image(`s${from + i};`, mb))]).flat();

async function send(messages: Message[], enabled = true) {
  loaded.runtime.flagValues.set("image-budget", enabled);
  return runner.emitContext(messages);
}
const images = (messages: Message[]) => messages.flatMap((message) =>
  Array.isArray((message as { content: unknown }).content)
    ? (message as { content: { type: string; data?: string }[] }).content.filter((block) => block.type === "image").map((block) => block.data!.split(";")[0])
    : []);
const notes = (messages: Message[]) => JSON.stringify(messages).split("Older image left out").length - 1;

test("is opt-in and leaves small conversations alone", async () => {
  const large = [user(), ...steps(11, 2)];
  assert.deepEqual(await send(large, false), large);
  const small = [user(), ...steps(18, 1)];
  assert.deepEqual(await send(small), small);
});

test("trims to the newest images and keeps the saved transcript", async () => {
  const transcript = [user(), ...steps(19, 1)];
  const saved = structuredClone(transcript);
  const sent = await send(transcript);
  assert.deepEqual(images(sent), ["s16", "s17", "s18"]);
  assert.equal(notes(sent), 16);
  assert.equal(sent.length, transcript.length);
  assert.deepEqual(transcript, saved);
  // With smaller images TARGET allows more than the minimum of three.
  assert.equal(images(await send([user(), ...steps(36, 0.5)])).length, 4);
});

test("never drops images the model has not seen, or images from the user", async () => {
  const shots = Array.from({ length: 11 }, (_, i) => image(`n${i};`, 2));
  const parallel = [user(image("mine;", 17)), ...steps(8, 2), assistant(), tool(...shots.slice(0, 5)), tool(...shots.slice(5))];
  assert.deepEqual(images(await send(parallel)), ["mine", ...shots.map(({ data }) => data.split(";")[0])]);
  // Seen once, they fall under the budget at the next call.
  assert.deepEqual(images(await send([...parallel, assistant(), tool()])), ["mine", "n8", "n9", "n10"]);
});

// 30 images each: 2 MB ones go from eleven to three, 2.4 MB ones from ten to three.
for (const [mb, most, expected] of [[2, 10, 3], [2.4, 9, 3]]) test(`changes an already sent prefix only when it trims, not on every call (${mb} MB)`, async () => {
  const transcript = [system("prompt"), user(), ...steps(10, mb), system("tools changed"), ...steps(20, mb, 10)];
  let previous: Message[] = [];
  let breaks = 0;
  for (let end = 2; end <= transcript.length; end += 1) {
    if (transcript[end]?.role !== "assistant" && end !== transcript.length) continue;
    const sent = await send(transcript.slice(0, end));
    assert.deepEqual(sent.map(({ role }) => role), transcript.slice(0, end).map(({ role }) => role));
    if (JSON.stringify(sent.slice(0, previous.length)) !== JSON.stringify(previous)) breaks += 1;
    assert.ok(images(sent).length <= most);
    previous = sent;
  }
  assert.equal(breaks, expected);
});
