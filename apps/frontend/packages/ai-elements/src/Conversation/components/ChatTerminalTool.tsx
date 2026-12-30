import { TestResults, type ToolHeaderProps } from "@repo/ai-elements";
import { Skeleton } from "@repo/design-system";
import { lazy, memo, Suspense, useMemo } from "react";

import { parseTapResults } from "../lib/tap-results";
import { terminalCommand, terminalAction, terminalResult } from "../lib/tool-presentation";

const Terminal = lazy(() => import("@repo/ai-elements/terminal").then((module) => ({ default: module.Terminal })));

export function ChatTerminalTool({
  nested,
  toolName,
  title,
  input,
  output,
  errorText,
  running,
  state,
}: {
  nested?: boolean;
  toolName?: string;
  title?: string;
  input: unknown;
  output: unknown;
  errorText?: string;
  running: boolean;
  state?: ToolHeaderProps["state"];
}) {
  const result = terminalResult(output);
  return (
    <TerminalContent
      {...result}
      nested={nested}
      toolName={toolName}
      title={title}
      command={terminalCommand(input)}
      failure={errorText ?? result.failure}
      running={running}
      state={state}
    />
  );
}

// SDK snapshots can recreate tool objects. Primitive props keep a completed
// terminal independent of subsequent assistant text chunks.
const TerminalContent = memo(function TerminalContent({
  command,
  nested,
  toolName,
  title,
  stdout,
  failure,
  running,
  state,
  exitCode,
  backgrounded,
}: {
  command: string;
  nested?: boolean;
  toolName?: string;
  title?: string;
  stdout: string;
  failure?: string;
  running: boolean;
  state?: ToolHeaderProps["state"];
  exitCode?: number;
  backgrounded: boolean;
}) {
  const action = terminalAction(command, title, toolName);
  const suites = useMemo(() => (!running ? parseTapResults(stdout) : null), [stdout, running]);
  const output = useMemo(() => [stdout, failure].filter(Boolean).join("\n"), [stdout, failure]);
  return (
    <>
      {suites && <TestResults suites={suites} />}
      <Suspense fallback={<Skeleton className="h-5 w-48" />}>
        <Terminal
          nested={nested}
          toolName={toolName}
          command={command}
          commandLabel={action.title}
          icon={action.icon}
          output={output}
          isStreaming={running}
          state={state}
          failed={failure !== undefined || (exitCode !== undefined && exitCode !== 0)}
          exitCode={exitCode}
          backgrounded={backgrounded}
        />
      </Suspense>
    </>
  );
});
