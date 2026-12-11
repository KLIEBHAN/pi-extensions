import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";

// Keep legacy substring checks even inside scripts and remote command strings.
const CONFIRM_PATTERNS = ["rm -rf", "sudo ", "git reset --hard", "git clean -fd", "mkfs", "dd if="];
const MAX_COMMAND_PREVIEW_CHARS = 2_000;

// Inspect literal commands, not arbitrary shell expansions. Keep quoted arguments
// together so a commit message or search pattern isn't mistaken for a command.
function* commands(source: string): Generator<string[]> {
  const tokens = /#[^\n]*|[;|&()\n`]|\d*(?:>>?|<<?)&?|(?:[^\s;|&()'"`\\<>]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/g;
  let words: string[] = [];
  let redirect = false;
  // Only a standalone cat with a quoted delimiter is unambiguously data here.
  // In particular, keep inspecting shell heredocs and pipelines into a shell.
  const script = source.replace(/^([ \t]*cat[ \t]+<<[ \t]*(['"])(\w+)\2[ \t]*\n)[\s\S]*?^\3$/gm, "$1$3");
  for (const [token] of script.replaceAll("\\\n", "").matchAll(tokens)) {
    if (token.startsWith("#")) continue;
    if (/^\d*[<>]/.test(token)) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else if (/^[;|&()\n`]$/.test(token)) {
      if (words.length) yield words;
      words = [];
    } else {
      words.push(token.replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g, "$1$2$3"));
    }
  }
  if (words.length) yield words;
}

const wrapperOptions = new Map<string, string[]>([
  ["command", []], ["exec", ["-a"]], ["nohup", []],
  ["time", ["-f", "--format", "-o", "--output"]],
  ["timeout", ["-s", "--signal", "-k", "--kill-after"]],
  ["env", ["-u", "-C", "--unset", "--chdir", "-S", "--split-string"]],
  ["sudo", ["-u", "-g", "-h", "-C", "-p", "-D", "-R", "-T", "-r", "-t", "-U", "--prompt", "--user",
    "--group", "--host", "--chdir", "--chroot", "--close-from", "--command-timeout", "--role", "--type", "--other-user"]],
]);

type Risk = "stash" | "process" | "reset" | "nested";

function checkSource(source: string, depth = 0): Risk | undefined {
  let confirmation: Risk | undefined;
  for (const words of commands(source)) {
    const risk = checkCommand(words, depth);
    if (risk && risk !== "reset") return risk;
    if (risk) confirmation = risk;
  }
  return confirmation;
}

function checkCommand(words: string[], depth: number): Risk | undefined {
  if (depth > 4) return "nested";
  let i = 0;
  while (i < words.length) {
    const word = words[i++];
    const name = word.slice(word.lastIndexOf("/") + 1);
    if (/^[A-Za-z_]\w*=/.test(word) || /^(?:if|then|elif|else|while|until|do|!|\{)$/.test(word)) continue;
    const operands = wrapperOptions.get(name);
    if (operands) {
      while (words[i]?.startsWith("-")) {
        const option = words[i++];
        if (option === "--") break;
        if (name === "command" && /^-p*[vV]/.test(option)) return;
        let key: string;
        let value: string;
        if (option.startsWith("--")) {
          key = option.split("=", 1)[0];
          if (!operands.includes(key)) continue;
          value = option === key ? words[i++] : option.slice(key.length + 1);
        } else {
          // The first short option taking a value ends the cluster (-nu root, -nuroot).
          const flag = [...option].find((letter) => operands.includes(`-${letter}`));
          if (!flag) continue;
          key = `-${flag}`;
          value = option.slice(option.indexOf(flag) + 1) || words[i++];
        }
        if (name === "env" && (key === "-S" || key === "--split-string")) {
          // Only the split string is re-tokenized. In particular, keep the script after sh -c intact.
          const split = [...commands(value ?? "")].flat();
          return checkCommand(["env", ...split, ...words.slice(i)], depth + 1);
        }
      }
      if (name === "timeout") i++; // duration
      continue;
    }
    if (name === "sh" || name === "bash" || name === "zsh") {
      let hasCommand = false;
      while (/^[-+]./.test(words[i] ?? "")) {
        const option = words[i++];
        if (option === "--") break;
        if (option.startsWith("--")) {
          if (option === "--rcfile" || option === "--init-file") i++;
          continue;
        }
        if (option.includes("c")) hasCommand = option.startsWith("-");
        for (const flag of option) {
          if (flag === "o" || flag === "O") i++;
        }
      }
      if (hasCommand && words[i]) return checkSource(words[i], depth + 1);
    }
    if (name === "killall") return "process";
    if (name === "pkill") {
      for (; i < words.length && words[i] !== "--"; i++) {
        if (/^(?:--fu(?:l|ll)?$|-[a-zA-Z]*f)/.test(words[i])) return "process";
      }
    }
    if (name === "git") {
      while (words[i]?.startsWith("-")) {
        if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(words[i++])) i++;
      }
      const action = words[i++];
      if (action === "stash" && !["list", "show", "-h", "--help"].includes(words[i])) return "stash";
      if (action === "reset") {
        for (; i < words.length && words[i] !== "--"; i++) {
          if (/^--ha(?:r|rd)?$/.test(words[i])) return "reset";
        }
      }
    }
    break;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("bash", event)) return;
    const { command } = event.input;
    const risk = checkSource(command);
    if (risk === "nested") {
      return { block: true, reason: "Too many nested commands to inspect. Submit the inner step separately." };
    }
    if (risk === "stash") {
      return { block: true, reason: "Shared git stash: use a patch or WIP commit instead." };
    }
    if (risk === "process") {
      return { block: true, reason: "Broad process match: verify the exact PID before stopping it." };
    }
    const confirmation = risk === "reset" ? "git reset --hard" : CONFIRM_PATTERNS.find((p) => command.includes(p));
    if (!confirmation) return;
    // Never ask for approval of a command with a hidden suffix.
    if (command.length > MAX_COMMAND_PREVIEW_CHARS) {
      return { block: true, reason: "Command too long to review. Submit the sensitive step separately." };
    }
    if (!ctx.hasUI || !(await ctx.ui.confirm("Dangerous bash command", `Allow this command?\n\n${command}`))) {
      return { block: true, reason: `Blocked by permission-gate: ${confirmation}` };
    }
  });
}
