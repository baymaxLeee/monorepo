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
import { useRef, useState } from "react";

import { composerPillClassName } from "../../composer-control-styles";
import type { ConversationHost } from "../lib/session-host";

export type AuthorizationMode = "ask-for-approval" | "risk-based-approval" | "full-access";

const authorizationModeLabels: Record<AuthorizationMode, string> = {
  "ask-for-approval": "请求批准",
  "risk-based-approval": "帮我批准",
  "full-access": "完全访问",
};

const modeIcons = {
  "ask-for-approval": HandIcon,
  "risk-based-approval": ShieldCheckIcon,
  "full-access": ShieldAlertIcon,
};

const fullAccessCapabilities = [
  {
    icon: FolderClosedIcon,
    label: "文件和文件夹",
    detail: "读取、修改或删除当前环境中有权限访问的文件",
  },
  {
    icon: TerminalIcon,
    label: "终端命令",
    detail: "运行命令，可能安装软件或更改设置",
  },
  {
    icon: GlobeIcon,
    label: "网络",
    detail: "访问网站，可能向外部服务发送数据",
  },
];

export function ExecutionPolicy({
  location,
  value,
  onChange,
  disabled,
}: {
  location: ConversationHost["kind"];
  value: AuthorizationMode;
  onChange?: (value: AuthorizationMode) => void;
  disabled?: boolean;
}) {
  const [confirmingFullAccess, setConfirmingFullAccess] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const locked = disabled || !onChange;
  const triggerColor =
    value === "full-access" ? "text-warning-foreground" : "text-muted-foreground hover:text-foreground";
  const ActiveIcon = modeIcons[value];
  const local = location === "local";
  const descriptions: Record<AuthorizationMode, string> = {
    "ask-for-approval": "需要批准的操作都由你决定",
    "risk-based-approval": "自动审核常规请求，需本人确认时仍会询问你",
    "full-access": local ? "可在这台电脑上运行命令，访问项目之外的文件" : "可在云端环境中运行命令、读写文件和访问网络",
  };
  return (
    <>
      <Select
        value={value}
        onValueChange={(next) => {
          if (next === "full-access") {
            setConfirmingFullAccess(true);
          } else if (next === "ask-for-approval" || next === "risk-based-approval") {
            onChange?.(next);
          }
        }}
        disabled={locked}
      >
        <SelectTrigger
          ref={triggerRef}
          aria-label="授权策略"
          size="sm"
          className={`border-0 px-2.5 text-xs shadow-none data-[size=sm]:rounded-full [&>svg:last-child]:hidden ${triggerColor} ${composerPillClassName}`}
        >
          <ActiveIcon className="size-4" />
          <SelectValue>{authorizationModeLabels[value]}</SelectValue>
        </SelectTrigger>
        <SelectContent
          finalFocus={!confirmingFullAccess}
          side="top"
          align="start"
          alignItemWithTrigger={false}
          className="w-max max-w-[min(var(--available-width),calc(100vw-1rem))] min-w-0 rounded-3xl bg-popover/95 p-1 shadow-lg backdrop-blur-md"
        >
          {(Object.keys(modeIcons) as AuthorizationMode[]).map((value) => {
            const Icon = modeIcons[value];
            return (
              <SelectItem
                key={value}
                value={value}
                className={`min-h-11 rounded-xl py-1.5 pr-7 pl-2 text-compact leading-4 data-highlighted:bg-accent data-selected:bg-muted/70 ${value === "full-access" ? "text-warning-foreground focus:**:text-warning-foreground!" : ""}`}
              >
                <Icon className="size-4 self-center opacity-80" />
                <span className="flex min-w-0 flex-col items-start whitespace-normal">
                  <span className="font-medium">
                    {value === "full-access" ? "完全访问权限" : authorizationModeLabels[value]}
                  </span>
                  <span className={`text-xs leading-4 ${value === "full-access" ? "" : "text-muted-foreground!"}`}>
                    {descriptions[value]}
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
            {local ? "允许助手完全访问这台电脑？" : "允许助手完全访问云端环境？"}
          </AlertDialogTitle>
          <AlertDialogDescription className="leading-5">
            {local
              ? "助手将以你的系统账户运行命令，可访问项目之外的文件，通常无需逐项批准。"
              : "助手可在此会话的云端环境中直接运行命令。此设置不会授予访问你电脑上本地文件的权限。"}
          </AlertDialogDescription>
          <ul className="divide-y divide-border rounded-2xl bg-muted px-4 py-1">
            {fullAccessCapabilities.map(({ icon: Icon, label, detail }) => (
              <li key={label} className="flex items-center gap-3 py-2">
                <span className="grid size-6 shrink-0 place-items-center">
                  <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
                </span>
                <div>
                  <p className="text-compact leading-5 font-medium">{label}</p>
                  <p className="text-xs leading-4 text-foreground/65">{detail}</p>
                </div>
              </li>
            ))}
          </ul>
          <p className="text-sm leading-5 text-muted-foreground">
            请留意文件丢失和敏感数据泄露的风险。可随时在授权策略中切回「请求批准」。
          </p>
          <div className="flex justify-end gap-3">
            <AlertDialogCancel variant="secondary" className="h-9 rounded-full px-5 pointer-coarse:min-h-11">
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={locked}
              className="h-9 rounded-full px-5 pointer-coarse:min-h-11"
              onClick={() => {
                setConfirmingFullAccess(false);
                onChange?.("full-access");
              }}
            >
              <TriangleAlertIcon aria-hidden="true" className="size-3.5" />
              开启完全访问
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
