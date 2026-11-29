import { HoverCard, HoverCardContent, HoverCardTrigger } from "@repo/design-system/shadcn/hover-card";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@repo/design-system/shadcn/trace";
import { cn, getErrorMessage, isPublicHttpUrl } from "@repo/shared";
import type { Citation, SourceDocumentUIPart, SourceUrlUIPart } from "ai";
import { ArrowUpRightIcon, GlobeIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

export type SourceItem =
  | SourceUrlUIPart
  | SourceDocumentUIPart
  | Citation["source"]
  | {
      type?: "source-url" | "source-document";
      id?: string;
      title?: string;
      url?: string;
      sourceId?: string;
      mediaType?: string;
      filename?: string;
    };

export type SourcesProps = ComponentProps<typeof TraceCollapsible> & {
  sources?: SourceItem[];
  resolveSourceHref?: (source: SourceItem) => string | undefined;
  resolveSourceAction?: (source: SourceItem) => (() => Promise<void>) | undefined;
};

export function Sources({
  className,
  sources,
  resolveSourceHref,
  resolveSourceAction,
  children,
  ...props
}: SourcesProps) {
  if (sources && !sources.length) {
    return null;
  }
  return (
    <Trace className={cn("not-prose", className)}>
      <TraceCollapsible defaultOpen {...props}>
        {children ?? (
          <>
            <SourcesTrigger count={sources?.length ?? 0} />
            <SourcesContent>
              {sources?.map((source, index) => (
                <Source
                  key={sourceKey(source, index)}
                  source={source}
                  resolvedHref={resolveSourceHref?.(source)}
                  onOpen={resolveSourceAction?.(source)}
                />
              ))}
            </SourcesContent>
          </>
        )}
      </TraceCollapsible>
    </Trace>
  );
}

export type SourcesTriggerProps = ComponentProps<typeof TraceCollapsibleTrigger> & { count: number };

export function SourcesTrigger({ className, count, children, ...props }: SourcesTriggerProps) {
  return (
    <TraceCollapsibleTrigger className={cn("rounded-lg focus-visible:ring-ring/30", className)} {...props}>
      {children ?? (
        <>
          <TraceLine>
            <TraceIcon>
              <GlobeIcon />
            </TraceIcon>
            <TraceTitle>使用了 {count} 个来源</TraceTitle>
          </TraceLine>
        </>
      )}
    </TraceCollapsibleTrigger>
  );
}

export type SourcesContentProps = ComponentProps<typeof TraceCollapsibleContent>;

export function SourcesContent({ children, ...props }: SourcesContentProps) {
  return (
    <TraceCollapsibleContent {...props}>
      <Trace>{children}</Trace>
    </TraceCollapsibleContent>
  );
}

function sourceKey(source: SourceItem, index: number) {
  const value = source as Record<string, unknown>;
  return String(value.id ?? value.sourceId ?? value.url ?? index);
}

export type SourceProps = ComponentProps<"a"> & {
  source?: SourceItem;
  resolvedHref?: string;
  onOpen?: () => Promise<void>;
};

function isSafeResolvedHref(href: string): boolean {
  return isPublicHttpUrl(href) || (href.startsWith("/") && !href.startsWith("//"));
}

export function Source({
  className,
  source,
  resolvedHref,
  onOpen,
  href: propsHref,
  title: propsTitle,
  children,
  ...props
}: SourceProps) {
  const value = (source ?? {}) as Record<string, unknown>;
  const rawHref = resolvedHref ?? propsHref ?? (typeof value.url === "string" ? value.url : undefined);
  const href = rawHref && isSafeResolvedHref(rawHref) ? rawHref : undefined;
  const hostname = href && isPublicHttpUrl(href) ? new URL(href).hostname : undefined;
  const title = String(propsTitle ?? value.title ?? value.filename ?? hostname ?? value.url ?? propsHref ?? "来源");
  const content = (
    <TraceLine>
      <TraceTitle title={title}>
        {children ?? title}
        {href && <span className="sr-only">（在新标签页中打开）</span>}
      </TraceTitle>
      {href && (
        <TraceIcon>
          <ArrowUpRightIcon />
        </TraceIcon>
      )}
    </TraceLine>
  );
  if (href)
    return (
      <a className={className} href={href} title={propsTitle} rel="noreferrer" target="_blank" {...props}>
        {content}
      </a>
    );
  if (onOpen)
    return (
      <SourceAction
        onOpen={onOpen}
        className={cn("max-w-full rounded-lg focus-visible:ring-2 focus-visible:ring-ring", className)}
        aria-label={props["aria-label"]}
      >
        {content}
      </SourceAction>
    );
  return <div className={className}>{content}</div>;
}

export type InlineCitationProps = ComponentProps<"a"> & {
  index?: number;
  source?: SourceItem;
  resolvedHref?: string;
  onOpen?: () => Promise<void>;
  children?: ReactNode;
};

export function InlineCitation({
  className,
  index,
  source,
  resolvedHref,
  onOpen,
  children,
  href: propsHref,
  ...props
}: InlineCitationProps) {
  const value = (source ?? {}) as Record<string, unknown>;
  const rawHref = resolvedHref ?? propsHref ?? (typeof value.url === "string" ? value.url : undefined);
  const href = typeof rawHref === "string" && isSafeResolvedHref(rawHref) ? rawHref : undefined;
  const classNameMerged = cn(
    "inline-flex h-5 min-w-5 items-center justify-center rounded-full border bg-muted px-1.5 align-baseline text-[10px] font-medium text-muted-foreground hover:text-foreground",
    className,
  );
  if (!href && onOpen)
    return (
      <SourceAction onOpen={onOpen} className={classNameMerged} aria-label={props["aria-label"]}>
        {children ?? index ?? "src"}
      </SourceAction>
    );
  if (!href) {
    return (
      <span className={classNameMerged} {...props}>
        {children ?? index ?? "src"}
      </span>
    );
  }
  return (
    <HoverCard>
      <HoverCardTrigger
        render={<a href={href} rel="noreferrer" target="_blank" className={classNameMerged} {...props} />}
      >
        {children ?? index ?? "src"}
        <span className="sr-only">（在新标签页中打开）</span>
      </HoverCardTrigger>
      <HoverCardContent className="break-words">
        <Source source={source} href={href} />
      </HoverCardContent>
    </HoverCard>
  );
}

function SourceAction({ onOpen, children, ...props }: ComponentProps<"button"> & { onOpen: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span>
      <button
        {...props}
        type="button"
        disabled={pending}
        aria-busy={pending}
        onClick={() => {
          setPending(true);
          setError(null);
          void onOpen()
            .catch((cause: unknown) => setError(getErrorMessage(cause)))
            .finally(() => setPending(false));
        }}
      >
        {children}
      </button>
      {error && (
        <span role="alert" className="ml-2 text-xs text-destructive">
          {error}
        </span>
      )}
    </span>
  );
}
