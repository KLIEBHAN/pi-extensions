import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	type Api,
	type AssistantMessage,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
	DEFAULT_COOLDOWN_SECONDS,
	MAX_COOLDOWN_SECONDS,
	clearCooldownState,
	createFallbackStreamSimple,
	detectMonthlyAllowance429,
	parseResetDurationFromMessage,
	parseRetryAfterHeader,
	readCooldownState,
	resolveFallbackModel,
	stripProviderAuth,
	writeCooldownState,
} from "../extensions/google-ai-ultra-fallback.ts";

function makeModel(provider: string, id: string, api: Api): Model<Api> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: provider === "cpa" ? "http://mac-mini:8317/v1" : "https://generativelanguage.googleapis.com/v1beta",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};
}

function makeMessage(model: Model<Api>, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 12,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_700_000_000_000,
		...overrides,
	};
}

const emptyContext: TranscriptContext = {
	messages: [{ role: "user", content: "hi", timestamp: 1_700_000_000_000 }],
};

test("parseRetryAfterHeader handles numeric seconds and HTTP-dates", () => {
	const nowMs = Date.parse("2026-12-10T10:00:00Z");
	assert.equal(parseRetryAfterHeader("7200", nowMs), 7200);
	assert.equal(parseRetryAfterHeader(" 30 ", nowMs), 30);
	assert.equal(parseRetryAfterHeader("Thu, 10 Dec 2026 12:00:00 GMT", nowMs), 7200);
	assert.equal(parseRetryAfterHeader("Thu, 10 Dec 2026 09:00:00 GMT", nowMs), 0);
	assert.equal(parseRetryAfterHeader("invalid", nowMs), undefined);
	assert.equal(parseRetryAfterHeader(undefined, nowMs), undefined);
});

test("parseResetDurationFromMessage parses Pi's formatted countdowns", () => {
	assert.equal(parseResetDurationFromMessage("Resets in 12d 4h."), 12 * 86_400 + 4 * 3_600);
	assert.equal(parseResetDurationFromMessage("Monthly limit reached (resets in 5h 18m)."), 5 * 3_600 + 18 * 60);
	assert.equal(parseResetDurationFromMessage("Resets in 45m."), 45 * 60);
	assert.equal(parseResetDurationFromMessage("No reset time here."), undefined);
});

test("detectMonthlyAllowance429 separates allowance 429 from burst, non-429, zero-limit, and 401", () => {
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			retryAfterSeconds: 86_400,
			errorMessage: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
		}),
		{ isAllowance429: true, cooldownSeconds: 86_400 },
	);

	// Daily allowance phrasing without long Retry-After
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			errorMessage: "429 You've reached your daily allowance for this model.",
		}),
		{ isAllowance429: true, cooldownSeconds: DEFAULT_COOLDOWN_SECONDS },
	);

	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			errorMessage: "429 Monthly Google AI Ultra allowance reached (resets in 2d 3h).",
		}),
		{ isAllowance429: true, cooldownSeconds: 2 * 86_400 + 3 * 3_600 },
	);

	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			retryAfterSeconds: 999 * 86_400,
			errorMessage: "429 Rate limit exceeded",
		}),
		{ isAllowance429: true, cooldownSeconds: MAX_COOLDOWN_SECONDS },
	);

	// 1-minute burst 429 (short Retry-After or explicit per-minute wording) must NOT trigger fallback
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			retryAfterSeconds: 30,
			errorMessage: "429 Resource has been exhausted (e.g. check quota).",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			retryAfterSeconds: 600,
			errorMessage: "429 Too many requests per minute (RPM limit).",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);

	// Zero-limit unsupported model (raw or Pi-formatted) must NOT trigger fallback
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			errorMessage: "429 Rate limit exceeded for model foo (limit: 0 requests per day)",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 429,
			retryAfterSeconds: 3_600,
			errorMessage: "429 Resource exhausted gemini-foo is not available on the Google AI Ultra plan. Choose another model.",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);

	// Non-429 status must NEVER trigger fallback even if message mentions allowance wording
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 403,
			errorMessage: "403 You've reached your monthly allowance",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);
	assert.deepEqual(
		detectMonthlyAllowance429({
			status: 401,
			errorMessage: "401 Request had invalid authentication credentials. Run /login to sign in again.",
		}),
		{ isAllowance429: false, cooldownSeconds: 0 },
	);
});

test("cooldown persistence preserves max deadline, retains in-memory fallback, and deletes file on clear", () => {
	const dir = mkdtempSync(join(tmpdir(), "ultra-fallback-cooldown-"));
	const file = join(dir, "cooldown.json");
	const unwritableDirAsFile = join(dir, "blocked");
	try {
		assert.equal(readCooldownState(file, 1_000), undefined);
		assert.equal(
			writeCooldownState(
				file,
				{
					cooldownUntil: 20_000,
					reason: "long reset",
					updatedAt: "2026-12-10T10:00:00.000Z",
					modelId: "gemini-4-neon",
				},
				1_000,
			),
			true,
		);
		// Shorter overlapping write must preserve longer active deadline
		writeCooldownState(
			file,
			{
				cooldownUntil: 10_000,
				reason: "shorter reset",
				updatedAt: "2026-12-10T10:00:01.000Z",
				modelId: "gemini-4-neon",
			},
			2_000,
		);
		assert.equal(readCooldownState(file, 5_000)?.cooldownUntil, 20_000);
		assert.equal(existsSync(file), true);

		// External removal (e.g. another Pi process running /ultra-fallback clear) takes effect immediately
		rmSync(file, { force: true });
		assert.equal(existsSync(file), false);
		assert.equal(readCooldownState(file, 5_000), undefined);

		// Clearing via helper also removes the file and in-memory state
		writeCooldownState(
			file,
			{
				cooldownUntil: 20_000,
				reason: "recreated",
				updatedAt: "2026-12-10T10:00:02.000Z",
				modelId: "gemini-4-neon",
			},
			3_000,
		);
		assert.equal(clearCooldownState(file), true);
		assert.equal(existsSync(file), false);
		assert.equal(readCooldownState(file, 5_000), undefined);

		// Corrupt file is ignored cleanly
		writeFileSync(file, "{not-valid-json", "utf8");
		assert.equal(readCooldownState(file, 5_000), undefined);
		clearCooldownState(file);

		// Disk persistence failure still retains in-memory cooldown
		mkdirSync(unwritableDirAsFile);
		const persisted = writeCooldownState(
			unwritableDirAsFile,
			{
				cooldownUntil: 30_000,
				reason: "disk failed",
				updatedAt: "2026-12-10T10:00:00.000Z",
			},
			1_000,
		);
		assert.equal(persisted, false);
		assert.equal(readCooldownState(unwritableDirAsFile, 5_000)?.cooldownUntil, 30_000);
		clearCooldownState(unwritableDirAsFile);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stripProviderAuth removes Google OAuth headers/apiKey/env before forwarding to CPA", () => {
	const opts = {
		apiKey: "google-secret",
		headers: { Authorization: "Bearer ya29.google-token", "X-Custom": "1" },
		env: { SECRET: "1" },
		reasoning: "high",
		maxTokens: 4096,
	} as SimpleStreamOptions & { env: Record<string, string> };

	const stripped = stripProviderAuth(opts) as Record<string, unknown>;
	assert.equal("apiKey" in stripped, false);
	assert.equal("headers" in stripped, false);
	assert.equal("env" in stripped, false);
	assert.equal(stripped.reasoning, "high");
	assert.equal(stripped.maxTokens, 4096);
});

test("createFallbackStreamSimple fails over in-turn on monthly 429 (including after start), strips auth, and respects clear generation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ultra-fallback-stream-"));
	const cooldownFilePath = join(dir, "cooldown.json");
	let nowMs = Date.parse("2026-12-10T10:00:00Z");
	let clearGen = 0;

	const ultraModel = makeModel("google-ai-ultra", "gemini-4-neon", "google-interactions" as Api);
	const cpaModel = makeModel("cpa", "gemini-api/gemini-4-neon", "openai-completions");

	let primaryCalls = 0;
	let fallbackCalls = 0;
	let fallbackSeenOptions: SimpleStreamOptions | undefined;

	const registry = {
		find(provider: string, id: string) {
			return provider === "cpa" && id === "gemini-api/gemini-4-neon" ? cpaModel : undefined;
		},
		hasConfiguredAuth() {
			return true;
		},
		streamSimple(model: Model<Api>, _context: TranscriptContext, options?: SimpleStreamOptions) {
			fallbackCalls += 1;
			fallbackSeenOptions = options;
			const s = createAssistantMessageEventStream();
			const msg = makeMessage(model, { content: [{ type: "text", text: "from-cpa" }] });
			queueMicrotask(() => {
				s.push({ type: "start", partial: msg });
				s.push({ type: "done", reason: "stop", message: msg });
				s.end();
			});
			return s;
		},
	};

	const wrapped = createFallbackStreamSimple({
		baseStreamSimple(model, _context, options) {
			primaryCalls += 1;
			const s = createAssistantMessageEventStream();
			const partial = makeMessage(model, { content: [], stopReason: "stop" });
			const errMsg = makeMessage(model, {
				content: [],
				stopReason: "error",
				errorMessage: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
			});
			void (async () => {
				await options?.onResponse?.({ status: 429, headers: { "Retry-After": "7200" } }, model);
				// Emit `start` before the SSE error to verify deferred-start failover still works cleanly
				s.push({ type: "start", partial });
				s.push({ type: "error", reason: "error", error: errMsg });
				s.end();
			})();
			return s;
		},
		getRegistry: () => registry,
		options: {
			cooldownFilePath,
			fallbackProviderId: "cpa",
			fallbackModelPrefix: "gemini-api/",
			now: () => nowMs,
			getClearGeneration: () => clearGen,
		},
	});

	try {
		const stream1 = wrapped(ultraModel, emptyContext, {
			headers: { Authorization: "Bearer ya29.secret-google-token" },
			reasoning: "high",
		});
		const events1 = [];
		for await (const ev of stream1) events1.push(ev);

		assert.equal(primaryCalls, 1);
		assert.equal(fallbackCalls, 1);
		assert.equal(events1.filter((e) => e.type === "start").length, 1);
		assert.equal(events1.some((e) => e.type === "error"), false);
		const done1 = events1.at(-1);
		assert.equal(done1?.type, "done");
		if (done1?.type === "done") {
			assert.equal(done1.message.provider, "cpa");
			assert.equal(done1.message.model, "gemini-api/gemini-4-neon");
		}
		assert.equal((fallbackSeenOptions as Record<string, unknown> | undefined)?.headers, undefined);
		assert.equal(fallbackSeenOptions?.reasoning, "high");

		const persisted = JSON.parse(readFileSync(cooldownFilePath, "utf8")) as { cooldownUntil: number };
		assert.equal(persisted.cooldownUntil, nowMs + 7200 * 1000);

		// 2nd call during cooldown skips primary completely
		nowMs += 60_000;
		const msg2 = await wrapped(ultraModel, emptyContext, { reasoning: "high" }).result();
		assert.equal(primaryCalls, 1);
		assert.equal(fallbackCalls, 2);
		assert.equal(msg2.provider, "cpa");

		// Simulate clear while an in-flight request fails: cleared cooldown must not be recreated
		clearGen += 1;
		clearCooldownState(cooldownFilePath);
		nowMs += 7200 * 1000;
		const stream3 = wrapped(ultraModel, emptyContext, { reasoning: "high" });
		clearGen += 1; // cleared after stream3 started
		await stream3.result();
		assert.equal(readCooldownState(cooldownFilePath, nowMs), undefined);
	} finally {
		clearCooldownState(cooldownFilePath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createFallbackStreamSimple handles CPA fallback stream throws cleanly without hanging or retrying", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ultra-fallback-cpa-err-"));
	const cooldownFilePath = join(dir, "cooldown.json");
	const ultraModel = makeModel("google-ai-ultra", "gemini-4-neon", "google-interactions" as Api);
	const cpaModel = makeModel("cpa", "gemini-api/gemini-4-neon", "openai-completions");
	let fallbackCalls = 0;

	const registry = {
		find(provider: string, id: string) {
			return provider === "cpa" && id === "gemini-api/gemini-4-neon" ? cpaModel : undefined;
		},
		hasConfiguredAuth() {
			return true;
		},
		streamSimple() {
			fallbackCalls += 1;
			throw new Error("CPA unreachable");
		},
	};

	const wrapped = createFallbackStreamSimple({
		baseStreamSimple(model, _context, options) {
			const s = createAssistantMessageEventStream();
			const errMsg = makeMessage(model, {
				content: [],
				stopReason: "error",
				errorMessage: "429 You've reached your monthly Google AI Ultra allowance in third-party apps.",
			});
			void (async () => {
				await options?.onResponse?.({ status: 429, headers: { "retry-after": "3600" } }, model);
				s.push({ type: "error", reason: "error", error: errMsg });
				s.end();
			})();
			return s;
		},
		getRegistry: () => registry,
		options: { cooldownFilePath, fallbackProviderId: "cpa", fallbackModelPrefix: "gemini-api/" },
	});

	try {
		// In-turn failover throws synchronously -> must end stream with error, never retry or hang
		const msg1 = await wrapped(ultraModel, emptyContext).result();
		assert.equal(fallbackCalls, 1);
		assert.equal(msg1.stopReason, "error");
		assert.equal(msg1.provider, "cpa");
		assert.match(msg1.errorMessage ?? "", /CPA unreachable/);

		// Subsequent call during active cooldown -> must also return error stream, not throw synchronously
		const msg2 = await wrapped(ultraModel, emptyContext).result();
		assert.equal(fallbackCalls, 2);
		assert.equal(msg2.stopReason, "error");
		assert.match(msg2.errorMessage ?? "", /CPA unreachable/);
	} finally {
		clearCooldownState(cooldownFilePath);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createFallbackStreamSimple does NOT fail over on 1-minute burst 429 or unmapped models", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ultra-fallback-nofailover-"));
	const cooldownFilePath = join(dir, "cooldown.json");

	const ultraModel = makeModel("google-ai-ultra", "gemini-4-neon", "google-interactions" as Api);
	const cpaModel = makeModel("cpa", "gemini-api/gemini-4-neon", "openai-completions");
	let fallbackCalls = 0;

	const registry = {
		find(provider: string, id: string) {
			return provider === "cpa" && id === "gemini-api/gemini-4-neon" ? cpaModel : undefined;
		},
		hasConfiguredAuth() {
			return true;
		},
		streamSimple() {
			fallbackCalls += 1;
			return createAssistantMessageEventStream();
		},
	};

	const wrapped = createFallbackStreamSimple({
		baseStreamSimple(model, _context, options) {
			const s = createAssistantMessageEventStream();
			const errMsg = makeMessage(model, {
				content: [],
				stopReason: "error",
				errorMessage: "429 Resource has been exhausted (burst limit).",
			});
			void (async () => {
				await options?.onResponse?.({ status: 429, headers: { "retry-after": "20" } }, model);
				s.push({ type: "error", reason: "error", error: errMsg });
				s.end();
			})();
			return s;
		},
		getRegistry: () => registry,
		options: { cooldownFilePath, fallbackProviderId: "cpa", fallbackModelPrefix: "gemini-api/" },
	});

	try {
		const result = await wrapped(ultraModel, emptyContext).result();
		assert.equal(result.stopReason, "error");
		assert.equal(fallbackCalls, 0);
		assert.equal(readCooldownState(cooldownFilePath), undefined);

		assert.equal(
			resolveFallbackModel(registry, "gemini-4-carbon", {
				fallbackProviderId: "cpa",
				fallbackModelPrefix: "gemini-api/",
			}),
			undefined,
		);
	} finally {
		clearCooldownState(cooldownFilePath);
		rmSync(dir, { recursive: true, force: true });
	}
});
