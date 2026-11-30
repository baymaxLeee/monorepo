import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/design-system";
import { ShieldCheckIcon } from "lucide-react";

import { composerControlClassName } from "../../composer-control-styles";

export type ApprovalPolicyValue = "never" | "on-request" | "unless-trusted" | "granular";
export type PermissionProfileValue = ":read-only" | ":workspace" | ":danger-full-access";
export type AuthorizationMode = "ask-for-approval" | "risk-based-approval" | "full-access";

export interface ExecutionPolicyValue {
  approvalPolicy: ApprovalPolicyValue;
  permissionProfile: PermissionProfileValue;
}

const authorizationModeLabels: Record<AuthorizationMode, string> = {
  "ask-for-approval": "请求批准",
  "risk-based-approval": "风险审批",
  "full-access": "完全访问",
};

const authorizationModePolicies: Record<AuthorizationMode, ExecutionPolicyValue> = {
  "ask-for-approval": { approvalPolicy: "on-request", permissionProfile: ":workspace" },
  "risk-based-approval": { approvalPolicy: "granular", permissionProfile: ":workspace" },
  "full-access": { approvalPolicy: "never", permissionProfile: ":danger-full-access" },
};

export function authorizationModeFromExecutionPolicy(value: ExecutionPolicyValue): AuthorizationMode {
  if (value.approvalPolicy === "never" && value.permissionProfile === ":danger-full-access") {
    return "full-access";
  }
  if (value.approvalPolicy === "granular" && value.permissionProfile === ":workspace") {
    return "risk-based-approval";
  }
  return "ask-for-approval";
}

export function executionPolicyForAuthorizationMode(mode: AuthorizationMode): ExecutionPolicyValue {
  return { ...authorizationModePolicies[mode] };
}

export function ExecutionPolicy({
  approvalPolicy,
  permissionProfile,
  onChange,
  disabled,
  nextStep,
}: {
  approvalPolicy: ApprovalPolicyValue;
  permissionProfile: PermissionProfileValue;
  onChange?: (value: ExecutionPolicyValue) => void;
  disabled?: boolean;
  nextStep?: boolean;
}) {
  const locked = disabled || !onChange;
  const mode = authorizationModeFromExecutionPolicy({ approvalPolicy, permissionProfile });
  return (
    <Select
      value={mode}
      onValueChange={(next) => {
        if (next === "ask-for-approval" || next === "risk-based-approval" || next === "full-access") {
          onChange?.(executionPolicyForAuthorizationMode(next));
        }
      }}
      disabled={locked}
    >
      <SelectTrigger
        aria-label="授权策略"
        size="sm"
        className={`h-7 rounded-full border-0 bg-transparent px-2.5 text-xs text-muted-foreground shadow-none hover:bg-muted hover:text-foreground aria-expanded:bg-muted data-[size=sm]:rounded-full ${composerControlClassName}`}
      >
        <ShieldCheckIcon className="size-4" />
        <SelectValue>{authorizationModeLabels[mode]}</SelectValue>
      </SelectTrigger>
      <SelectContent className="min-w-80">
        {nextStep && <div className="px-2 py-1 text-xs text-muted-foreground">授权策略 · 下次模型调用生效</div>}
        <SelectItem value="ask-for-approval">
          <span className="flex flex-col">
            <span>请求批准</span>
            <span className="text-xs text-muted-foreground">编辑工作区外文件和使用互联网时始终询问</span>
          </span>
        </SelectItem>
        <SelectItem value="risk-based-approval">
          <span className="flex flex-col">
            <span>风险审批</span>
            <span className="text-xs text-muted-foreground">按风险类别询问或拒绝，不自动放行受限操作</span>
          </span>
        </SelectItem>
        <SelectItem value="full-access">
          <span className="flex flex-col">
            <span>完全访问</span>
            <span className="text-xs text-muted-foreground">可不受限制地访问互联网和运行环境中的任何文件</span>
          </span>
        </SelectItem>
      </SelectContent>
    </Select>
  );
}
