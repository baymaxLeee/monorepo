import {
  compileAuthorizationMode,
  type AuthorizationMode,
  type CompiledAuthorizationMode,
} from "./authorization-mode.js";
import {
  permissionProfileHasDeniedReads,
  type AdditionalPermissionProfile,
  type PermissionProfile,
  type SandboxPermissions,
} from "./permissions.js";

export type ExecPolicyDecision = "allow" | "prompt" | "prompt-user" | "forbidden";

export interface ExecPolicyRule {
  prefix: string[];
  decision: ExecPolicyDecision;
  reason?: string;
  bypassSandbox?: boolean;
}

export type ExecApprovalRequirement =
  | { type: "skip"; bypassSandbox: boolean; reason: string | null }
  | { type: "needs-approval"; reason: string | null }
  | { type: "needs-human-approval"; reason: string | null }
  | { type: "forbidden"; reason: string };

export interface CanonicalShellCommand {
  argv: string[];
  commands: string[][];
  analyzable: boolean;
}

const BROAD_ALLOW_PROGRAMS = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "env",
  "git",
  "rm",
  "python",
  "python3",
  "node",
  "sudo",
]);
const SHELL_PROGRAMS = new Set(["bash", "sh", "zsh"]);
const SHELL_CONTROL_PREFIXES = new Set(["!", "do", "elif", "else", "if", "then", "until", "while"]);
const MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH = 8;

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

function lowerShellScript(script: string): { commands: string[][]; analyzable: boolean } {
  const executable = executableShellText(script);
  script = executable.script;
  const commands: string[][] = [];
  let command: string[] = [];
  let token = "";
  let quote: "single" | "double" | null = null;
  let escaped = false;
  let analyzable = !executable.hasHeredoc;
  const flushToken = () => {
    if (token) command.push(token);
    token = "";
  };
  const flushCommand = () => {
    flushToken();
    while (command[0] && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(command[0])) command.shift();
    while (command[0] && SHELL_CONTROL_PREFIXES.has(command[0])) command.shift();
    if (command.length) commands.push(command);
    command = [];
  };

  for (let index = 0; index < script.length; index++) {
    const char = script[index]!;
    if (escaped) {
      token += char;
      escaped = false;
      continue;
    }
    if (quote === "single") {
      if (char === "'") quote = null;
      else token += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "'") {
      quote = "single";
      continue;
    }
    if (char === '"') {
      quote = quote === "double" ? null : "double";
      continue;
    }
    if (char === "`" || (char === "$" && ["(", "{"].includes(script[index + 1] ?? ""))) {
      analyzable = false;
    }
    if (char === "$") analyzable = false;
    if (quote === "double") {
      token += char;
      continue;
    }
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
  }
  return { commands, analyzable };
}

function commandsForPolicy(
  commands: readonly string[][],
  wrapperDepth = 0,
): { commands: string[][]; analyzable: boolean } {
  if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) {
    return { commands: commands.map((command) => [...command]), analyzable: false };
  }
  const result: string[][] = [];
  let analyzable = true;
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
  }
  return { commands: result, analyzable };
}

export function canonicalizeShellCommand(command: string): CanonicalShellCommand {
  const lowered = lowerShellScript(command);
  const policyCommands = commandsForPolicy(lowered.commands);
  return {
    argv: ["/bin/bash", "--noprofile", "--norc", "-c", command],
    commands: policyCommands.commands,
    analyzable: lowered.analyzable && policyCommands.analyzable,
  };
}

function matchesPrefix(command: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= command.length && prefix.every((part, index) => command[index] === part);
}

function validateRule(rule: ExecPolicyRule): ExecPolicyRule {
  if (rule.prefix.length === 0 || rule.prefix.some((part) => !part || /[\u0000-\u001f]/u.test(part))) {
    throw new Error("exec policy prefix must contain canonical argv tokens");
  }
  if (
    rule.decision === "allow" &&
    ((rule.prefix.length === 1 && BROAD_ALLOW_PROGRAMS.has(rule.prefix[0]!)) ||
      (SHELL_PROGRAMS.has(rule.prefix[0]!) && ["-c", "-lc"].includes(rule.prefix[1] ?? "")))
  ) {
    throw new Error(`exec policy allow prefix is too broad: ${rule.prefix.join(" ")}`);
  }
  return { ...rule, prefix: [...rule.prefix] };
}

function dangerousReason(command: readonly string[], wrapperDepth = 0): string | null {
  if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) return "command wrapper nesting exceeds safety limit";
  const program = command[0]?.split("/").at(-1);
  if (!program) return null;
  if (program === "rm") {
    const args = command.slice(1);
    const optionEnd = args.indexOf("--");
    const forced = args
      .slice(0, optionEnd === -1 ? args.length : optionEnd)
      .some(
        (argument) =>
          argument === "--force" ||
          (argument.startsWith("-") && !argument.startsWith("--") && argument.slice(1).includes("f")),
      );
    if (forced) return "forced deletion requires explicit review";
  }
  if (program === "sudo") return dangerousReason(command.slice(1), wrapperDepth + 1);
  if (program === "env") {
    let index = 1;
    while (index < command.length) {
      const argument = command[index]!;
      if (argument === "--") {
        index++;
        break;
      }
      if (argument === "-i" || argument === "--ignore-environment" || /^[^-][^=]*=/u.test(argument)) {
        index++;
        continue;
      }
      break;
    }
    return dangerousReason(command.slice(index), wrapperDepth + 1);
  }
  if (program === "trap") {
    const actionIndex = command[1] === "--" ? 2 : 1;
    const action = command[actionIndex];
    if (action && !action.startsWith("-")) {
      const lowered = lowerShellScript(action);
      for (const nested of lowered.commands) {
        const reason = dangerousReason(nested, wrapperDepth + 1);
        if (reason) return reason;
      }
    }
  }
  if (SHELL_PROGRAMS.has(program) && ["-c", "-lc"].includes(command[1] ?? "") && command[2]) {
    const lowered = lowerShellScript(command[2]);
    for (const nested of lowered.commands) {
      const reason = dangerousReason(nested, wrapperDepth + 1);
      if (reason) return reason;
    }
  }
  return null;
}

function fallbackDecision(
  command: readonly string[],
  authorization: CompiledAuthorizationMode,
): { decision: ExecPolicyDecision; reason: string | null } {
  const reason = dangerousReason(command);
  if (reason) {
    const disposition = authorization.review("dangerous-command", { humanOnly: true });
    return {
      decision: disposition === "allow" ? "allow" : disposition === "prompt-user" ? "prompt-user" : "prompt",
      reason,
    };
  }
  return { decision: "allow", reason: null };
}

const DECISION_WEIGHT: Record<ExecPolicyDecision, number> = {
  allow: 0,
  prompt: 1,
  "prompt-user": 2,
  forbidden: 3,
};

export class ExecPolicy {
  private readonly rules: ExecPolicyRule[];

  constructor(rules: readonly ExecPolicyRule[] = []) {
    this.rules = rules.map(validateRule);
  }

  evaluateCommand(command: readonly string[]) {
    const matches = this.rules.filter((rule) => matchesPrefix(command, rule.prefix));
    const matchedRule =
      matches.sort((left, right) => DECISION_WEIGHT[right.decision] - DECISION_WEIGHT[left.decision])[0] ?? null;
    return { decision: matchedRule?.decision ?? ("allow" as const), matchedRule };
  }

  requirement(input: {
    command: string;
    authorizationMode: AuthorizationMode;
    permissionProfile: PermissionProfile;
    sandboxPermissions: SandboxPermissions;
    additionalPermissions?: AdditionalPermissionProfile;
  }): ExecApprovalRequirement {
    if (input.sandboxPermissions === "with_additional_permissions" && !input.additionalPermissions) {
      return { type: "forbidden", reason: "with_additional_permissions requires additional_permissions" };
    }
    if (input.sandboxPermissions !== "with_additional_permissions" && input.additionalPermissions) {
      return { type: "forbidden", reason: "additional_permissions requires with_additional_permissions" };
    }
    const authorization = compileAuthorizationMode(input.authorizationMode);
    const canonical = canonicalizeShellCommand(input.command);
    const commands = canonical.commands.length ? canonical.commands : [canonical.argv];
    let selected: { decision: ExecPolicyDecision; reason: string | null; rule: ExecPolicyRule | null } = {
      decision: "allow",
      reason: null,
      rule: null,
    };
    let everyCommandExplicitlyAllowed = canonical.analyzable;
    for (const command of commands) {
      const evaluation = this.evaluateCommand(command);
      const fallback = fallbackDecision(command, authorization);
      const candidate = evaluation.matchedRule
        ? { decision: evaluation.decision, reason: evaluation.matchedRule.reason ?? null, rule: evaluation.matchedRule }
        : { ...fallback, rule: null };
      everyCommandExplicitlyAllowed &&= candidate.rule?.decision === "allow";
      if (DECISION_WEIGHT[candidate.decision] > DECISION_WEIGHT[selected.decision]) selected = candidate;
    }

    let commandRequirement: ExecApprovalRequirement;
    switch (selected.decision) {
      case "forbidden":
        commandRequirement = {
          type: "forbidden",
          reason: selected.reason ?? "command is forbidden by exec policy",
        };
        break;
      case "prompt-user":
      case "prompt": {
        const disposition = authorization.review(selected.rule ? "exec-policy-rule" : "dangerous-command", {
          humanOnly: selected.decision === "prompt-user",
        });
        commandRequirement =
          disposition === "allow"
            ? { type: "skip", bypassSandbox: false, reason: null }
            : disposition === "prompt-user"
              ? { type: "needs-human-approval", reason: selected.reason }
              : { type: "needs-approval", reason: selected.reason };
        break;
      }
      case "allow": {
        const bypassRequested =
          everyCommandExplicitlyAllowed &&
          commands.every((command) => {
            const rule = this.evaluateCommand(command).matchedRule;
            return rule?.decision === "allow" && rule.bypassSandbox === true;
          });
        commandRequirement = {
          type: "skip",
          bypassSandbox: bypassRequested && !permissionProfileHasDeniedReads(input.permissionProfile),
          reason: null,
        };
        break;
      }
    }

    // Owner/admin forbids are terminal. An approval for broader sandbox access
    // must never turn a forbidden command into an executable command.
    if (commandRequirement.type === "forbidden") return commandRequirement;
    if (input.sandboxPermissions === "use_default" || input.permissionProfile.type === "disabled") {
      return commandRequirement;
    }

    const sandboxDisposition = authorization.review("sandbox-escalation");
    const sandboxRequirement: ExecApprovalRequirement =
      sandboxDisposition === "allow"
        ? { type: "skip", bypassSandbox: false, reason: null }
        : sandboxDisposition === "prompt-user"
          ? { type: "needs-human-approval", reason: "command requests additional sandbox authority" }
          : { type: "needs-approval", reason: "command requests additional sandbox authority" };
    if (commandRequirement.type === "needs-human-approval") return commandRequirement;
    if (sandboxRequirement.type !== "skip") return sandboxRequirement;
    return commandRequirement;
  }
}
