import type { CommandApprovalPolicy } from "./execution/policy/authorization-mode.js";
import type { PermissionProfile } from "./execution/policy/permissions.js";
import { canonicalDigest } from "./protocol/canonical.js";
import {
  SHELL_PROGRAMS,
  SHELL_COMPOUND_PROGRAMS,
  MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH,
  commandProgram,
  isDynamicEvaluation,
  lowerShellScript,
  canonicalizeShellCommand,
} from "./shell-command/bash.js";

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

// A broad interpreter or wrapper prefix could authorize unrelated commands.
const BANNED_PREFIX_SUGGESTIONS: readonly (readonly string[])[] = [
  ["/bin/bash"],
  ["/bin/bash", "-c"],
  ["/bin/bash", "-lc"],
  ["/bin/sh"],
  ["/bin/sh", "-c"],
  ["/bin/sh", "-lc"],
  ["/bin/zsh"],
  ["/bin/zsh", "-c"],
  ["/bin/zsh", "-lc"],
  ["Rscript"],
  ["bash"],
  ["bash", "-c"],
  ["bash", "-lc"],
  ["bun"],
  ["bun", "-e"],
  ["bun", "run"],
  ["cmd"],
  ["cmd", "/c"],
  ["cmd", "/k"],
  ["cmd.exe"],
  ["cmd.exe", "/c"],
  ["cmd.exe", "/k"],
  ["dash"],
  ["dash", "-c"],
  ["deno"],
  ["deno", "eval"],
  ["env"],
  ["fish"],
  ["fish", "-c"],
  ["git"],
  ["julia"],
  ["julia", "-e"],
  ["ksh"],
  ["ksh", "-c"],
  ["lua"],
  ["lua", "-e"],
  ["node"],
  ["node", "-e"],
  ["nodejs"],
  ["nodejs", "-e"],
  ["npm", "run"],
  ["osascript"],
  ["perl"],
  ["perl", "-e"],
  ["php"],
  ["php", "-r"],
  ["pnpm", "run"],
  ["powershell"],
  ["powershell", "-Command"],
  ["powershell", "-EncodedCommand"],
  ["powershell", "-File"],
  ["powershell", "-c"],
  ["powershell.exe"],
  ["powershell.exe", "-Command"],
  ["powershell.exe", "-EncodedCommand"],
  ["powershell.exe", "-File"],
  ["powershell.exe", "-c"],
  ["pwsh"],
  ["pwsh", "-Command"],
  ["pwsh", "-EncodedCommand"],
  ["pwsh", "-File"],
  ["pwsh", "-c"],
  ["pwsh", "-e"],
  ["pwsh", "-ec"],
  ["pwsh", "-f"],
  ["py"],
  ["py", "-3"],
  ["pypy"],
  ["pypy3"],
  ["python"],
  ["python", "-"],
  ["python", "-c"],
  ["python3"],
  ["python3", "-"],
  ["python3", "-c"],
  ["pythonw"],
  ["pyw"],
  ["rm"],
  ["ruby"],
  ["ruby", "-e"],
  ["sh"],
  ["sh", "-c"],
  ["sh", "-lc"],
  ["sudo"],
  ["yarn", "run"],
  ["zsh"],
  ["zsh", "-c"],
  ["zsh", "-lc"],
];

function matchesPrefix(command: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= command.length && prefix.every((part, index) => command[index] === part);
}

function validateRule(rule: ExecPolicyRule): ExecPolicyRule {
  if (rule.prefix.length === 0 || rule.prefix.some((part) => !part || /[\u0000-\u001f]/u.test(part))) {
    throw new Error("exec policy prefix must contain canonical argv tokens");
  }
  const [program, ...args] = rule.prefix;
  const normalized = [commandProgram(program) ?? "", ...args];
  if (
    rule.decision === "allow" &&
    BANNED_PREFIX_SUGGESTIONS.some((banned) => normalized.length === banned.length && matchesPrefix(normalized, banned))
  ) {
    throw new Error(`exec policy allow prefix is too broad: ${rule.prefix.join(" ")}`);
  }
  return { ...rule, prefix: [...rule.prefix] };
}

function dangerousReason(command: readonly string[], wrapperDepth = 0): string | null {
  if (wrapperDepth > MAX_DANGEROUS_COMMAND_WRAPPER_DEPTH) return "command wrapper nesting exceeds safety limit";
  const program = commandProgram(command[0]);
  if (!program) return null;
  if (program === "rm" || program.startsWith("$")) {
    const args = command.slice(1);
    const optionEnd = args.indexOf("--");
    const forced = args
      .slice(0, optionEnd === -1 ? args.length : optionEnd)
      .some(
        (argument) =>
          argument === "--force" ||
          (argument.startsWith("-") && !argument.startsWith("--") && argument.slice(1).includes("f")),
      );
    if (forced)
      return program === "rm"
        ? "forced deletion requires explicit review"
        : "force option on an unresolved executable requires explicit review";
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
  if (SHELL_COMPOUND_PROGRAMS.has(program) || command[0]?.includes("(){")) {
    for (let index = 1; index < command.length; index++) {
      const nestedProgram = commandProgram(command[index]);
      if (!nestedProgram || !["env", "rm", "sh", "bash", "zsh", "sudo", "trap"].includes(nestedProgram)) continue;
      const reason = dangerousReason(command.slice(index), wrapperDepth + 1);
      if (reason) return reason;
    }
  }
  return null;
}

function fallbackDecision(
  command: readonly string[],
  approvalPolicy: CommandApprovalPolicy,
): { decision: ExecPolicyDecision; reason: string | null } {
  const reason = dangerousReason(command);
  if (reason) {
    // Full access has no review path for dangerous unmatched commands.
    if (approvalPolicy === "never") return { decision: "forbidden", reason };
    return { decision: "prompt", reason };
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

  get revision() {
    return canonicalDigest(this.rules);
  }

  withRules(rules: readonly ExecPolicyRule[]): ExecPolicy {
    return new ExecPolicy([...this.rules, ...rules]);
  }

  /** Select a requested prefix or derive a rule from the command. The shell
   * adapter only offers rules for completely classified, literal argv. */
  proposedAmendment(
    command: string,
    prefix?: readonly string[],
    sandboxPermissions?: "use_default" | "require_escalated",
  ): { command: string[] } | undefined {
    const parsed = canonicalizeShellCommand(command);
    if (!parsed.analyzable || !parsed.classificationComplete || parsed.commands.length === 0) return undefined;
    const matches = parsed.commands.map((argv) => ({ argv, rule: this.evaluateCommand(argv).matchedRule }));
    if (matches.some(({ rule }) => rule && rule.decision !== "allow")) return undefined;
    const requiresPrompt = (argv: readonly string[]) =>
      sandboxPermissions === "require_escalated" || dangerousReason(argv) !== null;
    const hasPolicyMatch = matches.some(({ rule }) => rule !== null);
    if (prefix?.length && !hasPolicyMatch) {
      try {
        const amended = this.withRules([{ prefix: [...prefix], decision: "allow", bypassSandbox: true }]);
        if (
          parsed.commands.every(
            (argv) => amended.evaluateCommand(argv).matchedRule?.decision === "allow" || !requiresPrompt(argv),
          )
        ) {
          // A proposal must actually match a command; unrelated model input is
          // not an authority the user has been asked to grant.
          if (parsed.commands.some((argv) => matchesPrefix(argv, prefix))) return { command: [...prefix] };
        }
      } catch {
        /* An invalid suggestion still permits an exact-command proposal. */
      }
    }
    const prompted = matches.find(({ argv, rule }) => !rule && requiresPrompt(argv));
    const candidate = prompted?.argv ?? (!hasPolicyMatch ? parsed.commands[0] : undefined);
    if (!candidate) return undefined;
    try {
      validateRule({ prefix: candidate, decision: "allow", bypassSandbox: true });
      return { command: [...candidate] };
    } catch {
      return undefined;
    }
  }

  evaluateCommand(command: readonly string[]) {
    const matches = this.rules.filter((rule) => matchesPrefix(command, rule.prefix));
    const matchedRule =
      matches.sort((left, right) => DECISION_WEIGHT[right.decision] - DECISION_WEIGHT[left.decision])[0] ?? null;
    return { decision: matchedRule?.decision ?? ("allow" as const), matchedRule };
  }

  requirement(input: {
    command: string;
    sandboxPermissions?: "use_default" | "require_escalated";
    approvalPolicy: CommandApprovalPolicy;
    permissionProfile: PermissionProfile;
  }): ExecApprovalRequirement {
    const { approvalPolicy } = input;
    // An explicit override must be admissible before a prefix or the base profile can allow a launch.
    if (approvalPolicy === "never" && input.sandboxPermissions === "require_escalated") {
      return { type: "forbidden", reason: "Approval policy is never. You cannot request escalated permissions." };
    }
    const canonical = canonicalizeShellCommand(input.command);
    const literal = canonical.analyzable && canonical.classificationComplete && canonical.commands.length > 0;
    // The host receives the original script. Words extracted from an opaque
    // shell invocation are evidence for restrictions, never for extra authority.
    const commands = canonical.commands;
    let selected: { decision: ExecPolicyDecision; reason: string | null; rule: ExecPolicyRule | null } = {
      decision: "allow",
      reason: null,
      rule: null,
    };
    let bypassRequested = literal;
    for (const command of commands) {
      const evaluation = this.evaluateCommand(command);
      const candidate =
        evaluation.matchedRule && (literal || evaluation.decision !== "allow")
          ? {
              decision: evaluation.decision,
              reason: evaluation.matchedRule.reason ?? null,
              rule: evaluation.matchedRule,
            }
          : { ...fallbackDecision(command, approvalPolicy), rule: null };
      bypassRequested &&= candidate.rule?.decision === "allow" && candidate.rule.bypassSandbox === true;
      if (DECISION_WEIGHT[candidate.decision] > DECISION_WEIGHT[selected.decision]) selected = candidate;
    }
    if (!canonical.classificationComplete) {
      // Runtime-specific floor: dynamically evaluated code and configured
      // restrictions must remain enforceable even when argv is opaque.
      const restriction = this.rules.reduce<ExecPolicyDecision>(
        (strongest, rule) => (DECISION_WEIGHT[rule.decision] > DECISION_WEIGHT[strongest] ? rule.decision : strongest),
        "allow",
      );
      const review = restriction !== "allow" || commands.some(isDynamicEvaluation);
      if (review) {
        const decision = approvalPolicy === "never" || restriction === "forbidden" ? "forbidden" : "prompt-user";
        if (DECISION_WEIGHT[decision] > DECISION_WEIGHT[selected.decision]) {
          selected = {
            decision,
            reason: "Shell command cannot be verified against the active execution policy",
            rule: null,
          };
        }
      }
    }

    if (
      selected.decision === "allow" &&
      input.sandboxPermissions === "require_escalated" &&
      input.permissionProfile.type !== "disabled" &&
      !bypassRequested
    ) {
      selected = { decision: "prompt", reason: "Run this command outside the command sandbox?", rule: null };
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
        if (approvalPolicy === "never") {
          commandRequirement = { type: "forbidden", reason: selected.reason ?? "exec policy requires approval" };
          break;
        }
        commandRequirement = {
          type: selected.decision === "prompt-user" ? "needs-human-approval" : "needs-approval",
          reason: selected.reason,
        };
        break;
      }
      case "allow": {
        commandRequirement = {
          type: "skip",
          bypassSandbox: bypassRequested,
          reason: null,
        };
        break;
      }
    }

    return commandRequirement;
  }
}
