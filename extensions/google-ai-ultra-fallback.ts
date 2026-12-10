import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type TranscriptContext,
	createAssistantMessageEventStream,
	isModelType,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ModelRegistry, getAgentDir } from "@earendil-works/pi-coding-agent";

export const ULTRA_PROVIDER_ID = "google-ai-ultra";
export const DEFAULT_FALLBACK_PROVIDER_ID = "cpa";
export const DEFAULT_FALLBACK_MODEL_PREFIX = "gemini-api/";
export const MIN_ALLOWANCE_RESET_SECONDS = 300;
export const DEFAULT_COOLDOWN_SECONDS = 3_600;
export const MAX_COOLDOWN_SECONDS = 31 * 86_400;

const ALLOWANCE_MESSAGE_RE =
	/reached (?:your (?:monthly|daily)|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached/i;
const SANITIZED_ALLOWANCE_RE =
	/rate limit exceeded(?: for model \S+)? \((?:limit:\s*(\d+)\s+)?(?:tokens|requests|usage|allowance) per (?:month|day)\)/i;
const PER_MINUTE_LIMIT_RE = /\b(?:per minute|requests per min(?:ute)?|tokens per min(?:ute)?|RPM|TPM)\b/i;
const NOT_ON_PLAN_RE = /is not available on the Google AI Ultra plan/i;
const RESET_DURATION_RE = /resets in\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?/i;

export interface CooldownState {
	readonly cooldownUntil: number;
	readonly reason: string;
	readonly updatedAt: string;
	readonly modelId?: string;
}

export interface AllowanceCheckInput {
	readonly status?: number;
	readonly retryAfterSeconds?: number;
	readonly errorMessage?: string;
}

export interface AllowanceCheckResult {
	readonly isAllowance429: boolean;
	readonly cooldownSeconds: number;
}

export interface FallbackOptions {
	readonly fallbackProviderId?: string;
	readonly fallbackModelPrefix?: string;
	readonly cooldownFilePath?: string;
	readonly now?: () => number;
	readonly getClearGeneration?: () => number;
}

export type StreamSimpleFn = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

type ExtendedStreamOptions = SimpleStreamOptions & {
	readonly env?: Record<string, string>;
};

const inMemoryCooldowns = new Map<string, CooldownState>();

export function getCooldownFilePath(override?: string): string {
	if (override) return override;
	const fromEnv = process.env.PI_GOOGLE_AI_ULTRA_COOLDOWN_FILE?.trim();
	if (fromEnv) return fromEnv;
	return join(getAgentDir(), "google-ai-ultra-cooldown.json");
}

function getFallbackProviderId(override?: string): string {
	return override ?? (process.env.PI_GOOGLE_AI_ULTRA_FALLBACK_PROVIDER?.trim() || DEFAULT_FALLBACK_PROVIDER_ID);
}

function getFallbackModelPrefix(override?: string): string {
	if (override !== undefined) return override;
	const fromEnv = process.env.PI_GOOGLE_AI_ULTRA_FALLBACK_MODEL_PREFIX;
	return fromEnv !== undefined ? fromEnv : DEFAULT_FALLBACK_MODEL_PREFIX;
}

/** Parse numeric seconds or an HTTP-date Retry-After header value into seconds. */
export function parseRetryAfterHeader(value: string | undefined, nowMs = Date.now()): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
		const seconds = Number(trimmed);
		return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
	}
	const targetMs = Date.parse(trimmed);
	if (!Number.isFinite(targetMs)) return undefined;
	return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
}

/** Parse Pi's formatted countdown (e.g. "Resets in 12d 4h" or "Resets in 5h 18m") into seconds. */
export function parseResetDurationFromMessage(message: string | undefined): number | undefined {
	if (!message) return undefined;
	const match = RESET_DURATION_RE.exec(message);
	if (!match) return undefined;
	const days = match[1] ? Number(match[1]) : 0;
	const hours = match[2] ? Number(match[2]) : 0;
	const minutes = match[3] ? Number(match[3]) : 0;
	const total = days * 86_400 + hours * 3_600 + minutes * 60;
	return total > 0 ? total : undefined;
}

function clampCooldownSeconds(seconds: number): number {
	return Math.min(MAX_COOLDOWN_SECONDS, Math.max(MIN_ALLOWANCE_RESET_SECONDS, Math.ceil(seconds)));
}

/**
 * Decide whether a Google AI Ultra failure is a monthly/daily allowance 429 (not a 1-minute burst
 * limit, auth expiry, non-429 error, or unsupported zero-limit model).
 */
export function detectMonthlyAllowance429(input: AllowanceCheckInput): AllowanceCheckResult {
	const msg = input.errorMessage ?? "";
	if (input.status !== undefined && input.status !== 429) {
		return { isAllowance429: false, cooldownSeconds: 0 };
	}

	const is429 = input.status === 429 || /^429\b/.test(msg.trim());
	if (!is429) {
		return { isAllowance429: false, cooldownSeconds: 0 };
	}

	const hasAllowanceText = ALLOWANCE_MESSAGE_RE.test(msg);
	const sanitized = SANITIZED_ALLOWANCE_RE.exec(msg);
	const isZeroLimit = sanitized?.[1] === "0" || NOT_ON_PLAN_RE.test(msg);
	const isPerMinuteText = PER_MINUTE_LIMIT_RE.test(msg);
	const hasLongRetryAfter =
		input.retryAfterSeconds !== undefined && input.retryAfterSeconds >= MIN_ALLOWANCE_RESET_SECONDS;

	if (isZeroLimit && !hasAllowanceText) {
		return { isAllowance429: false, cooldownSeconds: 0 };
	}

	const isAllowance429 =
		hasAllowanceText ||
		Boolean(sanitized) ||
		(hasLongRetryAfter && !isPerMinuteText);

	if (!isAllowance429) {
		return { isAllowance429: false, cooldownSeconds: 0 };
	}

	const parsedReset = parseResetDurationFromMessage(msg);
	const candidate = hasLongRetryAfter
		? input.retryAfterSeconds!
		: parsedReset !== undefined && parsedReset >= MIN_ALLOWANCE_RESET_SECONDS
			? parsedReset
			: DEFAULT_COOLDOWN_SECONDS;

	return {
		isAllowance429: true,
		cooldownSeconds: clampCooldownSeconds(candidate),
	};
}

function readCooldownFileOnly(filePath: string, nowMs: number): CooldownState | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const record = parsed as Record<string, unknown>;
		if (typeof record.cooldownUntil !== "number" || !Number.isFinite(record.cooldownUntil)) {
			return undefined;
		}
		if (record.cooldownUntil <= nowMs) return undefined;
		return {
			cooldownUntil: record.cooldownUntil,
			reason: typeof record.reason === "string" ? record.reason : "Monthly Google AI Ultra allowance reached",
			updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(nowMs).toISOString(),
			...(typeof record.modelId === "string" ? { modelId: record.modelId } : {}),
		};
	} catch {
		return undefined;
	}
}

export function readCooldownState(filePath: string, nowMs = Date.now()): CooldownState | undefined {
	const fromDisk = readCooldownFileOnly(filePath, nowMs);
	const fromMemory = inMemoryCooldowns.get(filePath);
	const activeMemory = fromMemory && fromMemory.cooldownUntil > nowMs ? fromMemory : undefined;
	if (!activeMemory && fromMemory) {
		inMemoryCooldowns.delete(filePath);
	}
	if (!fromDisk) return activeMemory;
	if (!activeMemory) return fromDisk;
	return fromDisk.cooldownUntil >= activeMemory.cooldownUntil ? fromDisk : activeMemory;
}

export function writeCooldownState(filePath: string, state: CooldownState, nowMs = Date.now()): boolean {
	const existing = readCooldownState(filePath, nowMs);
	const merged: CooldownState =
		existing && existing.cooldownUntil > state.cooldownUntil
			? { ...state, cooldownUntil: existing.cooldownUntil }
			: state;

	let tempPath: string | undefined;
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		writeFileSync(tempPath, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
		renameSync(tempPath, filePath);
		// Disk is the shared source of truth once persisted, so an external clear propagates immediately.
		inMemoryCooldowns.delete(filePath);
		return true;
	} catch {
		if (tempPath) {
			try {
				rmSync(tempPath, { force: true });
			} catch {
				// Best-effort cleanup of temp file.
			}
		}
		// Retain in-memory cooldown only when disk persistence fails.
		inMemoryCooldowns.set(filePath, merged);
		return false;
	}
}

export function clearCooldownState(filePath: string): boolean {
	inMemoryCooldowns.delete(filePath);
	try {
		rmSync(filePath, { force: true });
		return true;
	} catch {
		return false;
	}
}

function getHeaderCaseInsensitive(headers: Record<string, string>, name: string): string | undefined {
	const target = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === target) return value;
	}
	return undefined;
}

/**
 * Strip provider-specific auth resolved for `google-ai-ultra` so the fallback provider resolves its
 * own credentials and never receives Google's OAuth bearer token.
 */
export function stripProviderAuth(options?: SimpleStreamOptions): SimpleStreamOptions | undefined {
	if (!options) return undefined;
	const { apiKey: _apiKey, headers: _headers, env: _env, ...rest } = options as ExtendedStreamOptions;
	return rest;
}

export function resolveFallbackModel(
	registry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">,
	modelId: string,
	options?: FallbackOptions,
): Model<Api> | undefined {
	const providerId = getFallbackProviderId(options?.fallbackProviderId);
	const prefix = getFallbackModelPrefix(options?.fallbackModelPrefix);
	const targetId = `${prefix}${modelId}`;
	const candidate = registry.find(providerId, targetId);
	if (!candidate) return undefined;
	if (!registry.hasConfiguredAuth(candidate)) return undefined;
	return candidate;
}

function createErrorMessage(model: Model<Api>, error: unknown, aborted: boolean): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

function pushTerminalError(
	target: AssistantMessageEventStream,
	model: Model<Api>,
	error: unknown,
	aborted: boolean,
): void {
	const errEvent: AssistantMessageEvent = {
		type: "error",
		reason: aborted ? "aborted" : "error",
		error: createErrorMessage(model, error, aborted),
	};
	target.push(errEvent);
	target.end();
}

async function pipeFallbackSafely(
	registry: Pick<ModelRegistry, "streamSimple">,
	fallbackModel: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | undefined,
	target: AssistantMessageEventStream,
): Promise<void> {
	try {
		const fallbackStream = registry.streamSimple(fallbackModel, context, stripProviderAuth(options));
		for await (const event of fallbackStream) {
			target.push(event);
		}
		target.end();
	} catch (error) {
		pushTerminalError(target, fallbackModel, error, Boolean(options?.signal?.aborted));
	}
}

export interface FallbackStreamDeps {
	readonly baseStreamSimple: StreamSimpleFn;
	readonly getRegistry: () => Pick<ModelRegistry, "find" | "hasConfiguredAuth" | "streamSimple"> | undefined;
	readonly options?: FallbackOptions;
}

/**
 * Wrap `google-ai-ultra`'s `streamSimple` so monthly-allowance 429s fail over in-turn to the
 * configured CPA Gemini API model and persist a shared cooldown across Pi processes.
 */
export function createFallbackStreamSimple(deps: FallbackStreamDeps): StreamSimpleFn {
	const now = deps.options?.now ?? Date.now;
	const getClearGeneration = deps.options?.getClearGeneration ?? (() => 0);

	return (model, context, options) => {
		const output = createAssistantMessageEventStream();
		const cooldownPath = getCooldownFilePath(deps.options?.cooldownFilePath);
		const requestClearGeneration = getClearGeneration();

		void (async () => {
			const initialRegistry = deps.getRegistry();
			if (initialRegistry) {
				const activeCooldown = readCooldownState(cooldownPath, now());
				if (activeCooldown) {
					const fallbackModel = resolveFallbackModel(initialRegistry, model.id, deps.options);
					if (fallbackModel) {
						await pipeFallbackSafely(initialRegistry, fallbackModel, context, options, output);
						return;
					}
				}
			}

			let lastStatus: number | undefined;
			let lastRetryAfterSeconds: number | undefined;
			let pendingStart: AssistantMessageEvent | undefined;
			let emittedContent = false;

			const flushPendingStart = (): void => {
				if (pendingStart) {
					output.push(pendingStart);
					pendingStart = undefined;
				}
			};

			const tryAllowanceFallback = async (errorMessage: string | undefined): Promise<boolean> => {
				const check = detectMonthlyAllowance429({
					status: lastStatus,
					retryAfterSeconds: lastRetryAfterSeconds,
					errorMessage,
				});
				if (!check.isAllowance429) return false;

				const currentMs = now();
				if (getClearGeneration() === requestClearGeneration) {
					writeCooldownState(
						cooldownPath,
						{
							cooldownUntil: currentMs + check.cooldownSeconds * 1000,
							reason: (errorMessage ?? "429 monthly allowance reached").slice(0, 300),
							updatedAt: new Date(currentMs).toISOString(),
							modelId: model.id,
						},
						currentMs,
					);
				}

				const liveRegistry = deps.getRegistry();
				if (emittedContent || !liveRegistry) return false;

				const fallbackModel = resolveFallbackModel(liveRegistry, model.id, deps.options);
				if (!fallbackModel) return false;

				// Discard any unforwarded primary `start` so the fallback emits one clean `start`.
				pendingStart = undefined;
				await pipeFallbackSafely(liveRegistry, fallbackModel, context, options, output);
				return true;
			};

			const primaryOptions: SimpleStreamOptions = {
				...options,
				onResponse: async (response, responseModel) => {
					lastStatus = response.status;
					lastRetryAfterSeconds = parseRetryAfterHeader(
						getHeaderCaseInsensitive(response.headers, "retry-after"),
						now(),
					);
					await options?.onResponse?.(response, responseModel);
				},
			};

			try {
				const primaryStream = deps.baseStreamSimple(model, context, primaryOptions);
				for await (const event of primaryStream) {
					if (event.type === "start" && !emittedContent && !pendingStart) {
						// Defer `start` until the first content or terminal non-error event so an
						// SSE-delivered allowance 429 before any generated output can still fail over.
						pendingStart = event;
						continue;
					}

					if (event.type !== "error") {
						flushPendingStart();
						emittedContent = true;
						output.push(event);
						continue;
					}

					const isAborted = event.reason === "aborted" || Boolean(options?.signal?.aborted);
					if (!isAborted && (await tryAllowanceFallback(event.error.errorMessage))) {
						return;
					}
					flushPendingStart();
					output.push(event);
					output.end();
					return;
				}
				flushPendingStart();
				output.end();
			} catch (error) {
				const aborted = Boolean(options?.signal?.aborted);
				const errorMessage = error instanceof Error ? error.message : String(error);
				if (!aborted && (await tryAllowanceFallback(errorMessage))) {
					return;
				}
				flushPendingStart();
				pushTerminalError(output, model, error, aborted);
			}
		})();

		return output;
	};
}

function getBaseChatApi(provider: Provider): Api | undefined {
	const chatModel = provider.getModels().find((entry) => isModelType(entry, "chat"));
	return chatModel?.api;
}

export default function (pi: ExtensionAPI) {
	let activeRegistry: ModelRegistry | undefined;
	let wrapped = false;
	let clearGeneration = 0;

	pi.on("session_start", (_event, ctx) => {
		activeRegistry = ctx.modelRegistry;
		if (wrapped) return;

		const baseProvider = ctx.modelRegistry.getProvider(ULTRA_PROVIDER_ID);
		if (!baseProvider) return;

		const baseApi = getBaseChatApi(baseProvider);
		if (!baseApi) return;

		const streamSimple = createFallbackStreamSimple({
			baseStreamSimple: (model, context, options) => baseProvider.streamSimple(model, context, options),
			getRegistry: () => activeRegistry,
			options: { getClearGeneration: () => clearGeneration },
		});

		wrapped = true;
		// Intentionally omit `models` so Pi preserves the built-in `google-ai-ultra` catalog and OAuth auth.
		pi.registerProvider(ULTRA_PROVIDER_ID, {
			api: baseApi,
			streamSimple,
		});
	});

	pi.registerCommand("ultra-fallback", {
		description: "Show or clear the Google AI Ultra -> CPA 429 cooldown",
		handler: async (args, ctx) => {
			const cooldownPath = getCooldownFilePath();
			const subcommand = args.trim().toLowerCase();
			if (subcommand === "clear" || subcommand === "reset") {
				clearGeneration += 1;
				const cleared = clearCooldownState(cooldownPath);
				if (cleared) {
					ctx.ui.notify("Google AI Ultra fallback cooldown cleared.", "info");
				} else {
					ctx.ui.notify(`Failed to remove Google AI Ultra cooldown file: ${cooldownPath}`, "error");
				}
				return;
			}

			const state = readCooldownState(cooldownPath);
			const targetModelId = state?.modelId ?? "gemini-4-neon";
			const fallbackModel = resolveFallbackModel(ctx.modelRegistry, targetModelId);
			const targetLabel = fallbackModel ? `${fallbackModel.provider}/${fallbackModel.id}` : "not available";
			if (!state) {
				ctx.ui.notify(
					`Google AI Ultra fallback: inactive (wrapped=${wrapped ? "yes" : "no"}, target=${targetLabel})`,
					"info",
				);
				return;
			}
			const remainingMin = Math.max(1, Math.ceil((state.cooldownUntil - Date.now()) / 60_000));
			ctx.ui.notify(
				`Google AI Ultra fallback: active until ${new Date(state.cooldownUntil).toISOString()} (~${remainingMin}m left, model=${targetModelId}, target=${targetLabel})`,
				"warning",
			);
		},
	});
}
