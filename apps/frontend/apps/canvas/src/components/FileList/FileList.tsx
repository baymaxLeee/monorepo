import { Empty, EmptyDescription } from "@repo/design-system";
import { Info as IconInfoCircleFill } from "lucide-react";
import { type Key, type ReactNode } from "react";

import t from "@/utils/i18n";

export interface FileListProps<T> {
  emptyText: string;
  getItemKey: (item: T) => Key;
  items: T[];
  retentionDays?: number;
  renderAction?: (item: T) => ReactNode;
  renderDescription: (item: T) => ReactNode;
  renderIcon?: (item: T) => ReactNode;
  renderTitle: (item: T) => ReactNode;
}

export function FileList<T>({
  emptyText,
  getItemKey,
  items,
  retentionDays = 7,
  renderAction,
  renderDescription,
  renderIcon,
  renderTitle,
}: FileListProps<T>) {
  let content: ReactNode;
  if (items.length === 0) {
    content = (
      <div className="flex flex-1 items-center justify-center py-10">
        <Empty>
          <EmptyDescription>{emptyText}</EmptyDescription>
        </Empty>
      </div>
    );
  } else {
    content = (
      <div aria-label={t("文件列表")} className="min-h-0 flex-1 overflow-y-auto px-3 py-1" role="list">
        {items.map((item) => (
          <div
            className="flex min-h-[66px] items-center justify-between gap-3 rounded-[12px] p-3"
            key={getItemKey(item)}
            role="listitem"
          >
            <div className="flex min-w-0 items-center gap-2">
              {renderIcon ? (
                <div className="flex size-7 shrink-0 items-center justify-center">{renderIcon(item)}</div>
              ) : null}
              <div className="min-w-0">
                <div className="truncate text-sm font-medium leading-5.5 text-foreground">{renderTitle(item)}</div>
                <div className="flex min-w-0 items-center gap-2 text-xs leading-5 text-muted-foreground">
                  {renderDescription(item)}
                </div>
              </div>
            </div>
            {renderAction ? (
              <div className="flex size-7 shrink-0 items-center justify-center">{renderAction(item)}</div>
            ) : null}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 bg-muted px-6 py-2 text-sm leading-5.5 text-foreground">
        <IconInfoCircleFill aria-hidden className="shrink-0 text-primary" size={16} strokeWidth={1.5} />
        <span>{t("下载链接有效期为 {retentionDays} 天。", { retentionDays })}</span>
      </div>
      {content}
    </div>
  );
}
