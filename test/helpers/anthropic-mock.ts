import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import type { Model, ModelCompat } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export type WireBlock = Record<string, unknown>;
export type WireMessage = { role: string; content: string | WireBlock[]; output_config?: unknown };
export type WirePayload = {
  system?: Array<{ type: string; text: string; cache_control?: unknown }>;
  tools?: Array<{ name?: string; description?: string; type?: string }>;
  messages: WireMessage[];
};
export type MockSseReply = { tool?: { id: string; path: string }; text?: string; inputTokens: number };

function sendSse(res: ServerResponse, round: number, body: MockSseReply) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (event: string, data: unknown) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("message_start", {
    type: "message_start",
    message: {
      id: `msg_${round}`,
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-test",
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: body.inputTokens,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  });
  if (body.tool) {
    send("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: body.tool.id, name: "read", input: {} },
    });
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: body.tool.path }) },
    });
    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 10 },
    });
  } else {
    send("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    });
    send("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: body.text ?? "ok" },
    });
    send("content_block_stop", { type: "content_block_stop", index: 0 });
    send("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 10 },
    });
  }
  send("message_stop", { type: "message_stop" });
  res.end();
}

export async function startMockAnthropicProvider(
  t: TestContext,
  runtime: ModelRuntime,
  options: {
    providerId: string;
    compat?: ModelCompat;
    replyForRound: (round: number, payload: WirePayload) => MockSseReply;
  },
): Promise<{ model: Model<"anthropic-messages">; payloads: WirePayload[] }> {
  const payloads: WirePayload[] = [];
  let round = 0;

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      round++;
      const payload = JSON.parse(raw) as WirePayload;
      payloads.push(payload);
      sendSse(res, round, options.replyForRound(round, payload));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  runtime.registerProvider(options.providerId, {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    apiKey: "test-api-key",
    models: [{
      id: "claude-test",
      name: "Claude Test",
      api: "anthropic-messages",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 2048,
      compat: options.compat ?? { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
    }],
  });
  t.after(() => runtime.unregisterProvider(options.providerId));
  const model = runtime.getModel(options.providerId, "claude-test") as Model<"anthropic-messages"> | undefined;
  assert.ok(model);
  return { model, payloads };
}
