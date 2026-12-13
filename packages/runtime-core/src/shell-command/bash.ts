/** Only provably literal arguments may authorize a command.
 * Partial words can restrict execution. This scanner admits only what it can attest. */
export interface CanonicalShellCommand {
  commands: string[][];
  analyzable: boolean;
  classificationComplete: boolean;
}

export const SHELL_PROGRAMS = new Set(["bash", "sh", "zsh"]);
const SHELL_CONTROL_PREFIXES = new Set(["!", "do", "elif", "else", "if", "then", "until", "while"]);
export const SHELL_COMPOUND_PROGRAMS = new Set(["case", "select"]);
const SHELL_COMMAND_WRAPPERS = new Set(["builtin", "command"]);
export const MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH = 8;

function isOperatorStart(value: string, index: number): boolean {
  return value[index] === ";" || value[index] === "|" || value[index] === "&" || value[index] === "\n";
}

interface HeredocDelimiter {
  value: string;
  stripTabs: boolean;
}

/** Heredoc bodies are data, not shell programs. Keep the command lines for
 * policy classification and remove bodies before tokenizing. The presence of
 * a heredoc still makes the whole script ineligible for a reusable sandbox
 * bypass because its full shell grammar is intentionally not reconstructed. */
function executableShellText(script: string): { script: string; hasHeredoc: boolean } {
  const executable: string[] = [];
  const pending: HeredocDelimiter[] = [];
  let hasHeredoc = false;

  for (const line of script.split("\n")) {
    const delimiter = pending[0];
    if (delimiter) {
      const candidate = delimiter.stripTabs ? line.replace(/^\t+/u, "") : line;
      if (candidate === delimiter.value) pending.shift();
      continue;
    }

    executable.push(line);
    const pattern = /<<(-)?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_]+))/gu;
    for (const match of line.matchAll(pattern)) {
      const value = match[2] ?? match[3] ?? match[4];
      if (!value) continue;
      hasHeredoc = true;
      pending.push({ value, stripTabs: match[1] === "-" });
    }
  }
  return { script: executable.join("\n"), hasHeredoc };
}

// Dynamic syntax is not itself unsafe. Lower literal substitutions separately
// so dangerous commands remain reviewable without rejecting ordinary variables.
function commandSubstitutions(script: string): string[] {
  const substitutions: string[] = [];
  let quote: "single" | "double" | null = null;
  let escaped = false;

  for (let index = 0; index < script.length; index++) {
    const char = script[index]!;
    if (quote === "single") {
      if (char === "'") quote = null;
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'") {
      if (quote === null) quote = "single";
      continue;
    }
    if (char === '"') {
      quote = quote === "double" ? null : "double";
      continue;
    }
    if (char === "`") {
      let end = index + 1;
      let innerEscaped = false;
      for (; end < script.length; end++) {
        const inner = script[end]!;
        if (innerEscaped) {
          innerEscaped = false;
        } else if (inner === "\\") {
          innerEscaped = true;
        } else if (inner === "`") {
          break;
        }
      }
      if (end < script.length) {
        substitutions.push(script.slice(index + 1, end));
        index = end;
      }
      continue;
    }
    if (char !== "$" || script[index + 1] !== "(" || script[index + 2] === "(") continue;

    let depth = 1;
    let end = index + 2;
    let innerQuote: "single" | "double" | null = null;
    let innerEscaped = false;
    for (; end < script.length; end++) {
      const inner = script[end]!;
      if (innerQuote === "single") {
        if (inner === "'") innerQuote = null;
        continue;
      }
      if (innerEscaped) {
        innerEscaped = false;
        continue;
      }
      if (inner === "\\") {
        innerEscaped = true;
        continue;
      }
      if (inner === "'") {
        if (innerQuote === null) innerQuote = "single";
        continue;
      }
      if (inner === '"') {
        innerQuote = innerQuote === "double" ? null : "double";
        continue;
      }
      if (innerQuote === "double") continue;
      if (inner === "(") depth++;
      if (inner === ")" && --depth === 0) break;
    }
    if (depth === 0) {
      substitutions.push(script.slice(index + 2, end));
      index = end;
    }
  }
  return substitutions;
}

export function lowerShellScript(script: string): {
  commands: string[][];
  analyzable: boolean;
  classificationComplete: boolean;
} {
  const executable = executableShellText(script);
  script = executable.script;
  const commands: string[][] = [];
  let command: string[] = [];
  let token = "";
  let hasWord = false;
  let quote: "single" | "double" | null = null;
  let escaped = false;
  let analyzable = !executable.hasHeredoc;
  let classificationComplete = true;
  const flushToken = () => {
    if (hasWord || token) command.push(token);
    hasWord = false;
    token = "";
  };
  const flushCommand = () => {
    flushToken();
    while (command[0] && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(command[0])) {
      analyzable = false;
      command.shift();
    }
    while (command[0] && SHELL_CONTROL_PREFIXES.has(command[0])) {
      analyzable = false;
      command.shift();
    }
    if (command.length) commands.push(command);
    command = [];
  };

  for (let index = 0; index < script.length; index++) {
    const char = script[index]!;
    if (escaped) {
      if (char !== "\n") token += char;
      escaped = false;
      continue;
    }
    if (quote === "single") {
      if (char === "'") quote = null;
      else token += char;
      continue;
    }
    if (char === "\\") {
      analyzable = false;
      escaped = true;
      continue;
    }
    if (char === "'" && quote === null) {
      hasWord = true;
      quote = "single";
      continue;
    }
    if (char === '"') {
      hasWord = true;
      quote = quote === "double" ? null : "double";
      continue;
    }
    if (char === "$" || char === "`") analyzable = false;
    if (quote === "double") {
      token += char;
      continue;
    }
    // is_literal_word_or_number plus punctuation outside a word-only command.
    if (
      "{}*?[]~^#()<>".includes(char) ||
      (char === "=" && !token) ||
      (char === "&" && script[index + 1] !== "&") ||
      (/\s/u.test(char) && !" \t\n".includes(char))
    )
      analyzable = false;
    if (/\s/u.test(char) && char !== "\n") {
      flushToken();
      continue;
    }
    if (isOperatorStart(script, index)) {
      flushCommand();
      if ((char === "|" || char === "&") && script[index + 1] === char) index++;
      continue;
    }
    token += char;
  }
  if (escaped || quote) analyzable = false;
  flushCommand();
  for (const substitution of commandSubstitutions(script)) {
    const nested = lowerShellScript(substitution);
    commands.push(...nested.commands);
    analyzable = false;
    classificationComplete &&= nested.classificationComplete;
  }
  classificationComplete &&= !commands.some((command) => {
    const program = commandProgram(command[0]);
    return (
      !program ||
      program.startsWith("$") ||
      isDynamicEvaluation(command) ||
      SHELL_COMPOUND_PROGRAMS.has(program) ||
      command[0]?.includes("(){") === true
    );
  });
  return { commands, analyzable: analyzable && classificationComplete, classificationComplete };
}

export function isDynamicEvaluation(command: readonly string[]): boolean {
  let index = 0;
  let program = commandProgram(command[index]);
  if (program === "eval") return true;
  if (!program || !SHELL_COMMAND_WRAPPERS.has(program)) return false;
  index++;
  while (command[index]?.startsWith("-") && command[index] !== "--") index++;
  if (command[index] === "--") index++;
  program = commandProgram(command[index]);
  return program === "eval";
}

function commandsForPolicy(
  commands: readonly string[][],
  wrapperDepth = 0,
): { commands: string[][]; analyzable: boolean; classificationComplete: boolean } {
  if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) {
    return { commands: commands.map((command) => [...command]), analyzable: false, classificationComplete: false };
  }
  const result: string[][] = [];
  let analyzable = true;
  let classificationComplete = true;
  for (const command of commands) {
    result.push([...command]);
    const program = command[0]?.split("/").at(-1);
    if (!program || !SHELL_PROGRAMS.has(program) || !["-c", "-lc"].includes(command[1] ?? "") || !command[2]) {
      continue;
    }
    const lowered = lowerShellScript(command[2]);
    const nested = commandsForPolicy(lowered.commands, wrapperDepth + 1);
    result.push(...nested.commands);
    analyzable &&= lowered.analyzable && nested.analyzable;
    classificationComplete &&= lowered.classificationComplete && nested.classificationComplete;
  }
  return { commands: result, analyzable, classificationComplete };
}

export function canonicalizeShellCommand(command: string): CanonicalShellCommand {
  const lowered = lowerShellScript(command);
  const policyCommands = commandsForPolicy(lowered.commands);
  return {
    commands: policyCommands.commands,
    analyzable: lowered.analyzable && policyCommands.analyzable,
    classificationComplete: lowered.classificationComplete && policyCommands.classificationComplete,
  };
}

export function commandProgram(value: string | undefined): string | undefined {
  return value
    ?.split("/")
    .at(-1)
    ?.replace(/^[({]+|[)}]+$/gu, "");
}
