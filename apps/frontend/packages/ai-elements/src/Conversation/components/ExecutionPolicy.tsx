import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@repo/design-system";
import { CircleAlertIcon, HandIcon, ShieldCheckIcon } from "lucide-react";
import type { ComponentType, SVGProps } from "react";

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
  "risk-based-approval": "帮我批准",
  "full-access": "完全访问",
};

const authorizationModeOptions: Record<
  AuthorizationMode,
  { title: string; description: string; icon: ComponentType<SVGProps<SVGSVGElement>> }
> = {
  "ask-for-approval": {
    title: "请求批准",
    description: "编辑外部文件和使用互联网时始终询问",
    icon: HandIcon,
  },
  "risk-based-approval": {
    title: "帮我批准",
    description: "仅对检测到的风险操作请求批准",
    icon: ShieldCheckIcon,
  },
  "full-access": {
    title: "完全访问权限",
    description: "可不受限制地访问互联网和你电脑上的任何文件",
    icon: CircleAlertIcon,
  },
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
  const ActiveIcon = authorizationModeOptions[mode].icon;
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
        aria-label={nextStep ? "授权策略，下次模型调用生效" : "授权策略"}
        title={nextStep ? "下次模型调用生效" : undefined}
        size="sm"
        className={`h-7 rounded-full border-0 bg-transparent px-2.5 text-xs text-muted-foreground shadow-none hover:bg-muted hover:text-foreground aria-expanded:bg-muted data-[size=sm]:rounded-full ${composerControlClassName}`}
      >
        <ActiveIcon className="size-4" />
        <SelectValue>{authorizationModeLabels[mode]}</SelectValue>
      </SelectTrigger>
      <SelectContent className="min-w-80 p-1">
        {(
          Object.entries(authorizationModeOptions) as [
            AuthorizationMode,
            (typeof authorizationModeOptions)[AuthorizationMode],
          ][]
        ).map(([value, option]) => {
          const Icon = option.icon;
          return (
            <SelectItem
              key={value}
              value={value}
              className="items-start gap-3 px-3 py-2.5 pr-10 data-selected:bg-accent"
            >
              <Icon className="mt-0.5 size-5 text-muted-foreground" />
              <span className="flex min-w-0 flex-col items-start gap-0.5 whitespace-normal">
                <span className="font-medium text-foreground">{option.title}</span>
                <span className="text-xs leading-4 text-muted-foreground">{option.description}</span>
              </span>
            </SelectItem>
          );
        })}
      </SelectContent>
    </Select>
  );
}
