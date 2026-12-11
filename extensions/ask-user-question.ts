import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

interface QuestionOption {
	readonly label: string;
	readonly description: string;
	readonly preview?: string;
}

interface QuestionItem {
	readonly header?: string;
	readonly question: string;
	readonly multiSelect?: boolean;
	readonly options: readonly QuestionOption[];
}

const OptionSchema = Type.Object({
	label: Type.String({ description: "Short option label shown in the choice list." }),
	description: Type.String({ description: "Concise explanation of what choosing this option does." }),
	preview: Type.Optional(Type.String({ description: "Optional short snippet or preview for this option." })),
});

const QuestionSchema = Type.Object({
	header: Type.Optional(Type.String({ description: "Short category badge (e.g. 'Next step')." })),
	question: Type.String({ description: "Clear, specific question to ask the user." }),
	multiSelect: Type.Optional(Type.Boolean({ description: "Allow selecting multiple options." })),
	options: Type.Array(OptionSchema, {
		minItems: 1,
		description: "Choices to present (put the recommended option first; an 'Other' option is added automatically).",
	}),
});

const ParamsSchema = Type.Object({
	questions: Type.Union([
		Type.Array(QuestionSchema, { minItems: 1 }),
		Type.String({ description: "JSON-encoded array of questions (fallback for models that stringify nested arrays)." }),
	]),
});

function normalizeNewlines(value: string): string {
	return value.replace(/\r\n/g, "\n").replace(/\r/g, "");
}

function optionLine(option: QuestionOption, index: number): string {
	return `${index + 1}. ${normalizeNewlines(option.label)} — ${normalizeNewlines(option.description)}`;
}

function previewBlock(options: readonly QuestionOption[]): string {
	const blocks = options.flatMap((option, index) => {
		if (!option.preview) return [];
		const preview = normalizeNewlines(option.preview).slice(0, 600);
		return [`--- ${index + 1}. ${normalizeNewlines(option.label)} preview ---\n${preview}`];
	});
	return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
}

function decodeQuestions(raw: unknown): readonly QuestionItem[] | undefined {
	let parsed = raw;
	if (typeof parsed === "string") {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			return undefined;
		}
	}
	if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
	const result: QuestionItem[] = [];
	for (const entry of parsed) {
		if (!entry || typeof entry !== "object") return undefined;
		const rec = entry as Record<string, unknown>;
		if (typeof rec.question !== "string" || !rec.question.trim()) return undefined;
		let rawOptions = rec.options;
		if (typeof rawOptions === "string") {
			try {
				rawOptions = JSON.parse(rawOptions);
			} catch {
				return undefined;
			}
		}
		if (!Array.isArray(rawOptions) || rawOptions.length === 0) return undefined;
		const options: QuestionOption[] = [];
		for (const opt of rawOptions) {
			if (!opt || typeof opt !== "object") return undefined;
			const o = opt as Record<string, unknown>;
			if (typeof o.label !== "string" || typeof o.description !== "string") return undefined;
			options.push({
				label: o.label,
				description: o.description,
				...(typeof o.preview === "string" ? { preview: o.preview } : {}),
			});
		}
		result.push({
			...(typeof rec.header === "string" ? { header: rec.header } : {}),
			question: rec.question,
			...(typeof rec.multiSelect === "boolean" ? { multiSelect: rec.multiSelect } : {}),
			options,
		});
	}
	return result;
}

function parseMultiSelectAnswer(raw: string, options: readonly QuestionOption[]): string[] {
	const parts = raw
		.split(/[,;\n]+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	const selected: string[] = [];
	for (const part of parts) {
		if (/^\d+$/.test(part)) {
			const idx = Number.parseInt(part, 10) - 1;
			const match = options[idx];
			if (match) {
				selected.push(match.label);
				continue;
			}
		}
		selected.push(part);
	}
	return selected;
}

/**
 * Exposes `ask_user_question` for Pi over RPC/TUI using the dialog wire format that
 * T3 Code's Pi adapter upgrades into native interactive question cards.
 *
 * Deployment: `~/.pi/agent/extensions/ask-user-question.ts` stays a symlink to this file.
 * Keep `{ signal }` on every `ctx.ui.*` dialog and `""` as placeholder on the Other follow-up.
 * Verify protocol changes with `npm run test:package` plus a live Other reply in a Pi thread.
 */
export default function askUserQuestionExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user_question",
		label: "Ask User Question",
		description:
			"Ask the user one or more structured questions with selectable options (rendered as interactive question cards in T3 Code). An 'Other' custom-answer option is added automatically. Send any context or summary the user must read first via `send_to_user` before calling this tool.",
		promptSnippet:
			"ask_user_question: ask the user structured multiple-choice questions via interactive T3 Code question cards.",
		parameters: ParamsSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI) {
				return {
					content: [
						{
							type: "text",
							text: "Interactive UI is not available in this session. Ask the user directly in your text reply.",
						},
					],
					details: { unavailable: true },
				};
			}

			const questions = decodeQuestions(params.questions);
			if (!questions) {
				return {
					content: [{ type: "text", text: "Invalid questions payload: expected non-empty questions with options." }],
					details: { invalid: true },
				};
			}

			const answers: Array<{
				readonly header?: string;
				readonly question: string;
				readonly answer: string | readonly string[] | null;
				readonly cancelled?: boolean;
				readonly custom?: boolean;
			}> = [];

			for (const q of questions) {
				if (signal?.aborted) {
					return {
						content: [{ type: "text", text: "Question prompt aborted." }],
						details: { aborted: true, answers },
					};
				}

				const header = q.header ? normalizeNewlines(q.header) : undefined;
				const text = normalizeNewlines(q.question);
				const prefix = header ? `[${header}] ` : "";
				const lines = q.options.map((opt, index) => optionLine(opt, index));

				if (q.multiSelect === true) {
					const multiTitle = `${prefix}${text}\n\n${lines.join("\n")}\n\nEnter the numbers of all that apply.`;
					const raw = await ctx.ui.input(multiTitle, "1,2; or custom answer", { signal });
					if (raw === undefined) {
						answers.push({ ...(header ? { header } : {}), question: text, answer: null, cancelled: true });
					} else {
						answers.push({
							...(header ? { header } : {}),
							question: text,
							answer: parseMultiSelectAnswer(raw, q.options),
						});
					}
					continue;
				}

				const selectTitle = `${prefix}${text}${previewBlock(q.options)}`;
				const sentinel = `${q.options.length + 1}. Type something.`;
				const choice = await ctx.ui.select(selectTitle, [...lines, sentinel], { signal });

				if (choice === undefined) {
					answers.push({ ...(header ? { header } : {}), question: text, answer: null, cancelled: true });
					continue;
				}

				if (choice === sentinel) {
					const followUpTitle = `${prefix}${text}\n\n${lines.join("\n")}\n\nType your answer:`;
					const custom = await ctx.ui.input(followUpTitle, "", { signal }); // empty placeholder: T3 detects this follow-up and auto-fills the card's free text
					if (custom === undefined) {
						answers.push({ ...(header ? { header } : {}), question: text, answer: null, cancelled: true });
					} else {
						answers.push({
							...(header ? { header } : {}),
							question: text,
							answer: custom,
							custom: true,
						});
					}
					continue;
				}

				const matchedIndex = lines.indexOf(choice);
				const matchedOption =
					matchedIndex >= 0
						? q.options[matchedIndex]
						: /^\d+$/.test(choice.trim())
							? q.options[Number.parseInt(choice.trim(), 10) - 1]
							: undefined;

				answers.push({
					...(header ? { header } : {}),
					question: text,
					answer: matchedOption ? matchedOption.label : choice,
				});
			}

			const summary = answers
				.map((entry, index) => {
					const label = entry.header ? `[${entry.header}] ${entry.question}` : entry.question;
					if (entry.cancelled) return `Q${index + 1} (${label}): [cancelled]`;
					const rendered = Array.isArray(entry.answer) ? entry.answer.join(", ") : String(entry.answer ?? "");
					return `Q${index + 1} (${label}): ${rendered}`;
				})
				.join("\n");

			return {
				content: [{ type: "text", text: summary }],
				details: { answers },
			};
		},
	});
}
