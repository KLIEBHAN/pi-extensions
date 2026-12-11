import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import {
  discoverAndLoadExtensions, ExtensionRunner, formatSkillsForPrompt, loadSkillsFromDir,
  ModelRegistry, ModelRuntime, SessionManager,
} from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pi-catalog-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, "my skills");
for (const name of ["alpha", "beta", "manual"]) {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${name} & </skills>"\ndisable-model-invocation: ${name === "manual"}\n---\nPrivate body`);
}
const { skills } = loadSkillsFromDir({ dir: root, source: "user" });
assert.equal(skills.length, 3);
skills.sort((a, b) => b.name.localeCompare(a.name));
const observer = join(dir, "observer.ts");
writeFileSync(observer, `export default pi => pi.on("before_agent_start", event => {
  event.systemPromptOptions.sections.observed = event.systemPrompt;
});`);
const loaded = await discoverAndLoadExtensions([resolve("extensions/compact-skill-catalog.ts"), observer], dir, dir);
assert.deepEqual(loaded.errors, []);
const registry = new ModelRegistry(await ModelRuntime.create({
  authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models"), refreshOnCreate: false,
}));
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, SessionManager.inMemory(dir), registry);

type Options = Parameters<ExtensionRunner["emitBeforeAgentStart"]>[1];
async function render(overrides: Partial<Options> = {}, enabled = true) {
  loaded.runtime.flagValues.set("compact-skill-catalog", enabled);
  const { systemPromptOptions } = await runner.emitBeforeAgentStart(
    { messageType: "user", prompt: "test" },
    { cwd: dir, skills, sections: { other: "unchanged" }, ...overrides },
  );
  const observed = systemPromptOptions.sections.observed;
  const native = observed.match(/<skills>\n[\s\S]*?\n<\/skills>/)?.[0];
  const [message] = await runner.emitContext([{
    role: "system", timestamp: 0, content: "", sections: native ? { skills: native } : {},
  }]);
  assert.equal(message.role, "system");
  const catalog = message.sections?.skills;
  return {
    skills: systemPromptOptions.skills,
    forceSystemPrompt: systemPromptOptions.forceSystemPrompt,
    prompt: native && catalog ? observed.replace(native, () => catalog) : observed,
    catalog: catalog ?? "",
  };
}

test("opt-in replaces only the rendered section and preserves skill data, visibility and order", async () => {
  const expected = structuredClone(skills);
  const original = await render({}, false);
  assert.match(original.prompt, /<location>/);
  const active = await render();
  assert.deepEqual(active.skills, expected);
  assert.equal(active.forceSystemPrompt, undefined);
  const prompt = active.prompt;
  assert.equal(prompt.match(/<available_skills>/g)?.length, 1);
  assert.ok(prompt.includes(join(root, "{name}", "SKILL.md")));
  assert.match(prompt, /beta: beta &amp; &lt;\/skills&gt;\nalpha: alpha &amp; &lt;\/skills&gt;/);
  assert.doesNotMatch(prompt, /manual|Private body|<location>/);
  assert.ok(prompt.length < original.prompt.length);
  const withoutCatalog = (s: string) => s.replace(/<skills>[\s\S]*?<\/skills>/, "");
  assert.equal(withoutCatalog(prompt), withoutCatalog(original.prompt));
  assert.equal((await render({}, false)).prompt, original.prompt);
});

test("preserves Pi's direct, hidden and absent reader behavior", async () => {
  assert.match((await render()).catalog, /Use the read tool/);
  assert.match((await render({ hiddenTools: ["read"] })).catalog, /Use bash/);
  const indirect = await render({ selectedTools: ["read"], hiddenTools: ["read"] });
  assert.match(indirect.catalog, /Load a skill's file/);
  assert.doesNotMatch(indirect.catalog, /Use the read tool/);
  assert.doesNotMatch((await render({ selectedTools: [] })).prompt, /<skills>/);
});

test("uses finalized readers and later patches without rewriting the transcript", async () => {
  await render({ selectedTools: ["read"] });
  const section = (reader: "bash" | "indirect") => `<skills>\n${formatSkillsForPrompt(skills, reader).trim()}\n</skills>`;
  const original = [section("bash"), section("indirect"), null, "custom"].map((skills, timestamp) => ({
    role: "system" as const, timestamp, content: "", sections: { skills, other: "unchanged" },
  }));
  const saved = structuredClone(original);
  const result = await runner.emitContext(original);
  assert.deepEqual(original, saved);
  const rendered = result.map(message => {
    assert.equal(message.role, "system");
    assert.equal(message.sections?.other, "unchanged");
    return message.sections?.skills;
  });
  assert.match(rendered[0] ?? "", /Use bash/);
  assert.match(rendered[1] ?? "", /Load a skill's file/);
  for (const text of rendered.slice(0, 2)) assert.match(text ?? "", /Skill files:/);
  assert.deepEqual(rendered.slice(2), [null, "custom"]);
});

test("falls back without dropping entries or replacing another extension's prompt", async () => {
  const visible = skills.filter(s => !s.disableModelInvocation);
  const [first, second] = visible;
  for (const options of [
    { skills: [] }, { skills: [first] }, { skills: skills.filter(s => s.disableModelInvocation) },
    { skills: [first, { ...second, filePath: join(dir, second.name, "SKILL.md") }] },
    { skills: [first, { ...second, filePath: join(root, "standalone.md") }] },
    { skills: [first, { ...second, name: "renamed" }] },
    { skills: [first, { ...second, description: "first\nsecond" }] },
    { sections: { skills: "owned" } }, { forceSystemPrompt: "opaque" },
  ]) {
    assert.deepEqual(await render(options), await render(options, false));
  }
});
