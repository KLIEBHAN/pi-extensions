import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import {
  discoverAndLoadExtensions, ExtensionRunner, loadSkillsFromDir,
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
  return systemPromptOptions;
}

test("opt-in replaces only the rendered section and preserves skill data, visibility and order", async () => {
  const original = await render({}, false);
  assert.match(original.sections.observed, /<location>/);
  const active = await render();
  assert.deepEqual(active.skills, skills);
  assert.equal(active.forceSystemPrompt, undefined);
  const prompt = active.sections.observed;
  assert.equal(prompt.match(/<available_skills>/g)?.length, 1);
  assert.ok(prompt.includes(join(root, "{name}", "SKILL.md")));
  assert.match(prompt, /beta: beta &amp; &lt;\/skills&gt;\nalpha: alpha &amp; &lt;\/skills&gt;/);
  assert.doesNotMatch(prompt, /manual|Private body|<location>/);
  assert.ok(prompt.length < original.sections.observed.length);
  const withoutCatalog = (s: string) => s.replace(/<skills>[\s\S]*?<\/skills>/, "");
  assert.equal(withoutCatalog(prompt), withoutCatalog(original.sections.observed));
  assert.equal((await render({}, false)).sections.observed, original.sections.observed);
});

test("preserves Pi's direct, hidden and absent reader behavior", async () => {
  assert.match((await render()).sections.skills, /Use the read tool/);
  assert.match((await render({ hiddenTools: ["read"] })).sections.skills, /Use bash/);
  const indirect = await render({ selectedTools: ["read"], hiddenTools: ["read"] });
  assert.match(indirect.sections.skills, /Load a skill's file/);
  assert.doesNotMatch(indirect.sections.skills, /Use the read tool/);
  assert.doesNotMatch((await render({ selectedTools: [] })).sections.observed, /<skills>/);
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
