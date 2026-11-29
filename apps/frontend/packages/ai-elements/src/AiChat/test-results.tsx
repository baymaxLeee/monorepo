import { CodeBlock, CodeBlockContent } from "@repo/design-system/shadcn/code-block";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceTitle,
} from "@repo/design-system/shadcn/trace";
import { CheckCircleIcon, CircleIcon, FlaskConicalIcon, XCircleIcon } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { SessionTraceLine } from "./session-trace-line";

export interface TestResult {
  id: string;
  name: string;
  status: "passed" | "failed" | "skipped" | "running";
  durationMs?: number;
  error?: string;
}
export interface TestSuiteResult {
  id: string;
  name: string;
  tests: TestResult[];
}
export type TestResultsProps = ComponentProps<"div"> & { suites: TestSuiteResult[]; isRunning?: boolean };

function useFailureDisclosure(failed: boolean) {
  const [open, setOpen] = useState(failed);
  const failedRef = useRef(failed);
  useEffect(() => {
    if (failed && !failedRef.current) setOpen(true);
    failedRef.current = failed;
  }, [failed]);
  return { open, onOpenChange: setOpen };
}

export function TestResults({ suites, isRunning = false, ...props }: TestResultsProps) {
  const tests = suites.flatMap((suite) => suite.tests);
  const failed = tests.filter((test) => test.status === "failed").length;
  const passed = tests.filter((test) => test.status === "passed").length;
  const disclosure = useFailureDisclosure(failed > 0);
  return (
    <Trace {...props}>
      <TraceCollapsible {...disclosure}>
        <TraceCollapsibleTrigger>
          <SessionTraceLine
            status={isRunning ? "running" : failed ? "error" : tests.length > 0 ? "completed" : undefined}
          >
            <TraceIcon>
              <FlaskConicalIcon />
            </TraceIcon>
            <TraceTitle>{isRunning ? "测试运行中" : `${passed} 项通过，${failed} 项失败`}</TraceTitle>
            <TraceDescription>共 {tests.length} 项</TraceDescription>
          </SessionTraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <Trace>
            {suites.map((suite) => (
              <TestSuite key={suite.id} suite={suite} />
            ))}
          </Trace>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}
export function TestSuite({ suite }: { suite: TestSuiteResult }) {
  const failed = suite.tests.some((test) => test.status === "failed");
  const disclosure = useFailureDisclosure(failed);
  return (
    <TraceCollapsible {...disclosure}>
      <TraceCollapsibleTrigger>
        <SessionTraceLine status={failed ? "error" : undefined}>
          <TraceTitle>{suite.name}</TraceTitle>
        </SessionTraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent>
        <Trace>
          {suite.tests.map((test) => (
            <Test key={test.id} result={test} />
          ))}
        </Trace>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
export function Test({ result }: { result: TestResult }) {
  return (
    <div className="flex-col items-stretch gap-2">
      <SessionTraceLine
        status={
          result.status === "failed"
            ? "error"
            : result.status === "running"
              ? "running"
              : result.status === "passed"
                ? "completed"
                : "pending"
        }
      >
        <TraceIcon>
          {result.status === "passed" ? (
            <CheckCircleIcon />
          ) : result.status === "failed" ? (
            <XCircleIcon />
          ) : (
            <CircleIcon />
          )}
        </TraceIcon>
        <TraceTitle className="whitespace-normal break-words" title={result.name}>
          {result.name}
        </TraceTitle>
        <span className="sr-only">{result.status}</span>
        {result.durationMs !== undefined ? <TraceDescription>{result.durationMs} ms</TraceDescription> : null}
      </SessionTraceLine>
      {result.error ? (
        <CodeBlock size="sm" variant="destructive">
          <CodeBlockContent wrap>{result.error}</CodeBlockContent>
        </CodeBlock>
      ) : null}
    </div>
  );
}
