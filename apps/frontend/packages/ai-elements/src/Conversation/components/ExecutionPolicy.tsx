import {
  AlertDialog,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@repo/design-system";
import {
  FolderIcon,
  GlobeIcon,
  HandIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  SquareTerminalIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useRef, useState, type ComponentType, type SVGProps } from "react";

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
    icon: ShieldAlertIcon,
  },
};

const fullAccessCapabilities = [
  { icon: FolderIcon, label: "文件和文件夹", detail: "读取、创建、修改或删除运行环境中有权访问的文件。" },
  { icon: SquareTerminalIcon, label: "终端命令", detail: "运行命令和脚本，安装软件或更改设置。" },
  { icon: GlobeIcon, label: "互联网", detail: "访问网站和外部服务，也可以向它们发送数据。" },
];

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
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const locked = disabled || !onChange;
  const mode = authorizationModeFromExecutionPolicy({ approvalPolicy, permissionProfile });
  const triggerColor =
    mode === "full-access" ? "text-warning-foreground" : "text-muted-foreground hover:text-foreground";
  const ActiveIcon = authorizationModeOptions[mode].icon;
  return (
    <>
      <Select
        value={mode}
        onValueChange={(next) => {
          if (next === "full-access") {
            setConfirmingFullAccess(true);
          } else if (next === "ask-for-approval" || next === "risk-based-approval") {
            onChange?.(executionPolicyForAuthorizationMode(next));
          }
        }}
        disabled={locked}
      >
        <SelectTrigger
          ref={triggerRef}
          aria-label={nextStep ? "授权策略，下次模型调用生效" : "授权策略"}
          title={nextStep ? "下次模型调用生效" : undefined}
          size="sm"
          className={`h-7 rounded-full border-0 bg-transparent px-2.5 text-xs shadow-none hover:bg-muted aria-expanded:bg-muted data-[size=sm]:rounded-full ${triggerColor} ${composerControlClassName}`}
        >
          <ActiveIcon className="size-4" />
          <SelectValue>{authorizationModeLabels[mode]}</SelectValue>
        </SelectTrigger>
        <SelectContent
          finalFocus={!confirmingFullAccess}
          side="top"
          align="start"
          alignItemWithTrigger={false}
          className="w-max max-w-[min(var(--available-width),calc(100vw-1rem))] min-w-0 rounded-3xl bg-popover/95 p-1 shadow-lg backdrop-blur-md"
        >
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
                className={`min-h-11 rounded-xl py-1.5 pr-7 pl-2 text-compact leading-4 data-highlighted:bg-accent data-selected:bg-muted/70 ${value === "full-access" ? "text-warning-foreground focus:**:text-warning-foreground!" : ""}`}
              >
                <Icon className="size-4 self-center opacity-80" />
                <span className="flex min-w-0 flex-col items-start whitespace-normal">
                  <span className="font-medium">{option.title}</span>
                  <span className={`text-xs leading-4 ${value === "full-access" ? "" : "text-muted-foreground!"}`}>
                    {option.description}
                  </span>
                </span>
              </SelectItem>
            );
          })}
        </SelectContent>
      </Select>
      <AlertDialog open={confirmingFullAccess} onOpenChange={setConfirmingFullAccess}>
        <AlertDialogContent
          finalFocus={triggerRef}
          className="max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] gap-3 overflow-y-auto rounded-3xl p-5 shadow-xl data-[size=default]:max-w-lg data-[size=default]:sm:max-w-lg"
        >
          <AlertDialogTitle className="flex items-center gap-2 text-lg font-semibold">
            <TriangleAlertIcon aria-hidden="true" className="size-5 shrink-0" />
            要开启完全访问权限吗？
          </AlertDialogTitle>
          <AlertDialogDescription className="leading-5">
            开启后，助手可以在当前运行环境中直接执行以下操作，无需逐项请求批准。
          </AlertDialogDescription>
          <ul className="divide-y divide-border/60 rounded-2xl bg-muted/70 px-4">
            {fullAccessCapabilities.map(({ icon: Icon, label, detail }) => (
              <li key={label} className="flex items-center gap-3 py-2.5">
                <Icon aria-hidden="true" className="size-5 shrink-0 text-muted-foreground" />
                <div>
                  <p className="text-sm font-medium">{label}</p>
                  <p className="text-xs leading-5 text-muted-foreground">{detail}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className="text-sm leading-5 text-muted-foreground">
            敏感数据可能被修改、删除或发送到外部。你可以随时在授权菜单中切回其他模式。
            {nextStep && "此更改将在下次模型调用时生效。"}
          </p>
          <div className="flex justify-end gap-2">
            <AlertDialogCancel variant="secondary" className="h-9 rounded-full px-4 pointer-coarse:min-h-11">
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={locked}
              className="h-9 rounded-full px-4 pointer-coarse:min-h-11"
              onClick={() => {
                setConfirmingFullAccess(false);
                onChange?.(executionPolicyForAuthorizationMode("full-access"));
              }}
            >
              <TriangleAlertIcon aria-hidden="true" />
              确认开启
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
