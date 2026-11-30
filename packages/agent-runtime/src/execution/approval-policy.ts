export type ApprovalPolicy = "never" | "on-request" | "unless-trusted" | "granular";

export type ApprovalPromptKind =
  | "dangerous-command"
  | "exec-policy-rule"
  | "external-side-effect"
  | "file-authority"
  | "mcp-tool"
  | "permission-request"
  | "sandbox-escalation"
  | "terminal-input";

/**
 * Product-level approval categories. These are deliberately expressed in the
 * repository's own execution vocabulary instead of mirroring a vendor wire
 * type. A disabled category rejects the request rather than silently granting
 * it.
 */
export interface GranularApprovalConfig {
  dangerousCommand: boolean;
  execPolicyRule: boolean;
  externalSideEffect: boolean;
  fileAuthority: boolean;
  mcpTool: boolean;
  permissionRequest: boolean;
  sandboxEscalation: boolean;
  terminalInput: boolean;
}

export interface ApprovalPolicyConfig {
  mode: ApprovalPolicy;
  granular?: Partial<GranularApprovalConfig>;
}

export type ApprovalPolicySource = ApprovalPolicy | ApprovalPolicyConfig;
export type ApprovalPromptDisposition = "deny" | "prompt" | "prompt-user";

const DEFAULT_GRANULAR_APPROVAL: GranularApprovalConfig = {
  dangerousCommand: true,
  execPolicyRule: true,
  externalSideEffect: true,
  fileAuthority: true,
  mcpTool: true,
  permissionRequest: true,
  sandboxEscalation: true,
  terminalInput: true,
};

const GRANULAR_FIELD: Record<ApprovalPromptKind, keyof GranularApprovalConfig> = {
  "dangerous-command": "dangerousCommand",
  "exec-policy-rule": "execPolicyRule",
  "external-side-effect": "externalSideEffect",
  "file-authority": "fileAuthority",
  "mcp-tool": "mcpTool",
  "permission-request": "permissionRequest",
  "sandbox-escalation": "sandboxEscalation",
  "terminal-input": "terminalInput",
};

export class CompiledApprovalPolicy {
  readonly mode: ApprovalPolicy;
  readonly granular: Readonly<GranularApprovalConfig>;

  constructor(source: ApprovalPolicySource) {
    const config = typeof source === "string" ? { mode: source } : source;
    this.mode = config.mode;
    this.granular = Object.freeze({ ...DEFAULT_GRANULAR_APPROVAL, ...config.granular });
  }

  /** Called only after an operation has been classified as requiring review. */
  prompt(kind: ApprovalPromptKind, options: { humanOnly?: boolean } = {}): ApprovalPromptDisposition {
    if (this.mode === "never") return "deny";
    if (this.mode === "granular" && !this.granular[GRANULAR_FIELD[kind]]) return "deny";
    return options.humanOnly ? "prompt-user" : "prompt";
  }
}

export function compileApprovalPolicy(source: ApprovalPolicySource): CompiledApprovalPolicy {
  return new CompiledApprovalPolicy(source);
}
