import { dirname, isAbsolute, join } from "node:path";
import { type ExtensionAPI, formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";

const flag = "compact-skill-catalog";
const singleLine = (text: string) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text);
const escapeText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export default function compactSkillCatalog(pi: ExtensionAPI) {
  pi.registerFlag(flag, {
    type: "boolean",
    default: false,
    description: "Show a shared skill path once, with one line per visible skill",
  });

  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    if (pi.getFlag(flag) !== true || !options?.sections || options.forceSystemPrompt !== undefined) return;
    if (Object.hasOwn(options.sections, "skills")) return;

    const visible = options.skills.filter((skill) => !skill.disableModelInvocation);
    if (visible.length < 2) return;
    const root = dirname(dirname(visible[0].filePath));
    if (!isAbsolute(root) || !singleLine(root)) return;

    // Only compress paths the model can reconstruct exactly. Mixed roots, standalone
    // Markdown and names unrelated to the directory keep Pi's native catalog.
    for (const { name, description, filePath } of visible) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !singleLine(description)) return;
      if (filePath !== join(root, name, "SKILL.md")) return;
    }

    const readers = ["read", "bash"] as const;
    const active = readers.filter((name) => options.selectedTools.includes(name));
    if (!active.length) return;
    const reader = active.find((name) => !options.hiddenTools.includes(name)) ?? "indirect";
    const native = formatSkillsForPrompt(visible, reader).trim();
    const start = native.indexOf("<available_skills>");
    if (start < 0 || !native.endsWith("</available_skills>")) return;

    const compact = [
      native.slice(0, start) + `Skill files: ${escapeText(join(root, "{name}", "SKILL.md"))}`,
      "<available_skills>",
      ...visible.map(({ name, description }) => `${name}: ${escapeText(description)}`),
      "</available_skills>",
    ].join("\n");
    if (compact.length < native.length) options.sections.skills = compact;
  });
}
