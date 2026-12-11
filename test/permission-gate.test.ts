import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { discoverAndLoadExtensions, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

// Exercise Pi's actual preflight dispatch without ever starting a shell.
const dir = mkdtempSync(join(tmpdir(), "pi-gate-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const loaded = await discoverAndLoadExtensions([resolve("extensions/permission-gate.ts")], dir, dir);
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);

const models = new ModelRegistry(await ModelRuntime.create({
  authPath: join(dir, "auth.json"), modelsPath: null, modelsStorePath: join(dir, "models"), refreshOnCreate: false,
}));

function gate(approve?: boolean) {
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, dir, SessionManager.inMemory(dir), models);
  const prompts: string[] = [];
  if (approve !== undefined) {
    runner.setUIContext({ ...runner.getUIContext(), confirm: async (_title, message) => {
      prompts.push(message);
      return approve;
    } }, "rpc");
  }
  return {
    prompts,
    check: (command: string) => runner.emitToolCall({
      type: "tool_call", toolCallId: "test", toolName: "bash", input: { command },
    }),
  };
}

test("stash changes and broad process matches cannot be approved, even later in a chain", async () => {
  const { check, prompts } = gate(true);
  for (const command of [
    "time git stash", "timeout -k 2 10s nohup killall worker", "sudo -D /tmp git stash",
    "command -v killall && killall worker", "command -p killall worker",
    "sudo -nu root killall worker", "sudo -nuroot killall worker", "sudo --user=root killall worker",
    "env -S 'sh -c' 'git stash drop'", "env --split-string='sh -c' 'git stash drop'",
    "env -iS 'bash -c' 'killall worker'", "env -S '-u VAR git' stash push",
    "bash -c -o pipefail 'git stash drop'", "bash -co pipefail 'git stash drop'",
    "bash -oc pipefail 'git stash drop'", "bash --init-file /dev/null -c 'git stash drop'",
    "bash --rcfile /dev/null -c -- 'git stash drop'", "bash -c +o pipefail 'killall worker'",
    "sudo --chdir /tmp git stash", "pkill --ful worker", "env -S 'git stash'", "env --split-string=git stash",
    "git -C/repo stash", "git --git-dir=/repo stash", "echo foo#bar; git stash",
    "git stash", "git stash push -u", "git stash pop", "git stash drop", "git stash clear",
    "git -C 'my repo' -c color.ui=false stash save", "git stash>/dev/null",
    "echo ready && env GIT_DIR=.git /usr/bin/git\tstash", "if true; then git stash; fi",
    "git reset --hard; sudo -u user pkill -9 -f worker", "pkill -if worker", "pkill --full worker",
    "true | /usr/bin/killall worker", "# comment\ncommand killall worker", "(git \\\nstash)",
    "bash -lc 'git stash'", "sh -c 'sudo killall worker'", "echo $(git stash)",
    "bash -euo pipefail -c 'git stash push -u'", "sudo -S -p '' killall node < \"$file\"",
    "bash <<'EOF'\ngit stash push -u\nEOF", "cat <<'EOF'\nnotes\nEOF\nkillall worker",
    "cat <<'EOF' | bash\nkillall worker\nEOF", "sudo --prompt '' pkill -f worker",
  ]) {
    assert.equal((await check(command))?.block, true, command);
  }
  assert.deepEqual(prompts, []);
});

test("read-only stash inspection, quoted text and unrelated arguments pass", async () => {
  const { check, prompts } = gate(false);
  for (const command of [
    "command -v killall", "command -V killall", "command -pv killall && git status",
    "env -S 'sh -c' 'git stash list'", "env -S printf 'text; killall worker'",
    "bash -c -o pipefail 'git stash show'", "bash --init-file /dev/null -c 'echo ok'",
    "git stash list", "git stash show -p", "git stash --help", "git reset --soft HEAD~",
    "git reset -- --hard", "git log --grep=stash", "echo 'git stash; killall worker'",
    "rg 'pkill -f' .", "git status # killall", "git add killall", "kill 123", "pkill -x example",
    "pkill -- -f", "killall-helper", "git stash-lint", "echo 'not a command'",
    "cat <<'EOF'\ngit stash push -u\nEOF", "bash -euo pipefail -c 'git stash list'",
    "cat <<\"END\"\nkillall worker\nEND\ngit status",
  ]) {
    assert.equal(await check(command), undefined, command);
  }
  assert.deepEqual(prompts, []);
});

test("hard reset and existing patterns require affirmative consent for the whole command", async () => {
  for (const command of [
    "git reset --har", "git reset --hard", "git -C repo reset -q --hard HEAD", "git reset --hard>out",
    "bash -euo pipefail -c 'git -C repo reset --hard'", "env -S 'sh -c' 'git -C repo reset --hard'",
    "bash -c 'git reset --hard'", "ssh host 'git reset --hard'", "sudo whoami", "git clean -fd", "rm -rf cache", "dd if=file", "mkfs",
  ]) {
    assert.equal((await gate().check(command))?.block, true, command);
    assert.equal((await gate(false).check(command))?.block, true, command);
    const { check, prompts } = gate(true);
    assert.equal(await check(command), undefined, command);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].endsWith(command));
  }
});

test("excessive shell nesting fails closed", async () => {
  let command = "git stash";
  for (let i = 0; i < 5; i++) command = `sh -c '${command.replaceAll("'", "'\\''")}'`;
  assert.match((await gate(true).check(command))?.reason ?? "", /nested/);
});

test("never approves a hidden suffix", async () => {
  const { check, prompts } = gate(true);
  assert.equal(await check("git reset --hard".padEnd(2000)), undefined);
  assert.equal((await check("git reset --hard".padStart(2001)))?.block, true);
  assert.equal(prompts.length, 1);
});
