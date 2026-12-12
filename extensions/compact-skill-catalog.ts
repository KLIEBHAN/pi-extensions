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

  const replacements = new Map<string, string>();
  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    replacements.clear();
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

    const catalog = [
      `Skill files: ${escapeText(join(root, "{name}", "SKILL.md"))}`,
      "<available_skills>",
      ...visible.map(({ name, description }) => `${name}: ${escapeText(description)}`),
      "</available_skills>",
    ].join("\n");
    // Pi finalizes readers after this hook and may change them between requests.
    // Match only the exact native sections, keeping each one's own reader hint.
    for (const reader of ["read", "bash", "indirect"] as const) {
      const native = formatSkillsForPrompt(visible, reader).trim();
      const start = native.indexOf("<available_skills>");
      if (start < 0 || !native.endsWith("</available_skills>")) continue;
      const compact = native.slice(0, start) + catalog;
      if (compact.length < native.length) {
        replacements.set(`<skills>\n${native}\n</skills>`, `<skills>\n${compact}\n</skills>`);
      }
    }
  });

  pi.on("context_with_system", ({ messages }) => {
    if (!replacements.size) return;
    // Transform the request copy, not the persisted transcript. Keep removals (null)
    // and patches belonging to other catalogs or extensions unchanged.
    for (const message of messages) {
      if (message.role !== "system" || !message.sections?.skills) continue;
      const compact = replacements.get(message.sections.skills);
      if (compact) message.sections.skills = compact;
    }
  });
}
