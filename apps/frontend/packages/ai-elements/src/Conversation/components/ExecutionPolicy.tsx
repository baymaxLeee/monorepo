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
  FolderClosedIcon,
  GlobeIcon,
  HandIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TerminalIcon,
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
  {
    icon: FolderClosedIcon,
    iconClassName: "size-5.5 fill-sky-300 text-sky-500 dark:fill-sky-400 dark:text-sky-300",
    label: "文件和文件夹",
    detail: "读取、创建、修改、上传或删除当前环境中可访问的文件",
  },
  {
    icon: TerminalIcon,
    iconClassName: "size-4.5 rounded-sm bg-neutral-700 p-0.5 stroke-3 text-neutral-50 dark:bg-neutral-600",
    label: "终端命令",
    detail: "运行命令、安装软件和更改系统设置",
  },
  {
    icon: GlobeIcon,
    iconClassName: "size-5.5 text-cyan-500 dark:text-cyan-400",
    label: "互联网和已连接的应用",
    detail: "访问网站、发送数据并使用已启用的插件",
  },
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
          <AlertDialogTitle className="flex items-center gap-2 text-xl font-semibold">
            <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0" />
            要开启完整访问权限吗？
          </AlertDialogTitle>
          <AlertDialogDescription className="leading-5">
            开启后，助手可以在当前运行环境中运行命令、使用互联网，以及创建和编辑文件，无需逐项请求批准。
          </AlertDialogDescription>
          <ul className="divide-y divide-border rounded-2xl bg-muted px-4 py-1">
            {fullAccessCapabilities.map(({ icon: Icon, iconClassName, label, detail }) => (
              <li key={label} className="flex items-center gap-3 py-2">
                <span className="grid size-6 shrink-0 place-items-center">
                  <Icon aria-hidden="true" className={iconClassName} />
                </span>
                <div>
                  <p className="text-compact leading-5 font-medium">{label}</p>
                  <p className="text-xs leading-4 text-foreground/65">{detail}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className="text-sm leading-5 text-muted-foreground">
            这会带来敏感数据丢失或泄露、提示注入等风险。你可以随时在授权菜单中关闭完全访问。
            {nextStep && "此更改将在下次模型调用时生效。"}
          </p>
          <div className="flex justify-end gap-3">
            <AlertDialogCancel variant="secondary" className="h-9 rounded-full px-5 pointer-coarse:min-h-11">
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={locked}
              className="h-9 rounded-full bg-red-100 px-5 hover:bg-red-200 pointer-coarse:min-h-11"
              onClick={() => {
                setConfirmingFullAccess(false);
                onChange?.(executionPolicyForAuthorizationMode("full-access"));
              }}
            >
              <TriangleAlertIcon aria-hidden="true" className="size-3.5" />
              确认
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
