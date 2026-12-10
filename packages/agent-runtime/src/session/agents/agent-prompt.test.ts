import assert from "node:assert/strict";
import test from "node:test";

import { renderAgentAssignment, renderAgentMessage, renderAgentTaskResult } from "./agent-prompt.js";

test("agent framework messages preserve provenance and escape untrusted content", () => {
  assert.equal(
    renderAgentAssignment({
      taskId: "task-1",
      taskName: "review",
      parentSessionId: "parent-1",
      message: "Inspect <unsafe> & report.",
    }),
    `<agent_assignment task_id="task-1" task_name="review" parent_session_id="parent-1">
Complete this assignment and report the result with send_message(target="parent") before ending your Turn.
<task>Inspect &lt;unsafe&gt; &amp; report.</task>
</agent_assignment>`,
  );
  assert.match(
    renderAgentMessage({ taskId: "task-1", taskName: "review", sender: "child", message: "Found <one>." }),
    /<agent_message[^>]*sender="child">\nFound &lt;one&gt;\.\n<\/agent_message>/,
  );
});

test("task notifications escape generic output and preserve failure and cancellation", () => {
  assert.equal(
    renderAgentTaskResult(
      { taskId: "task-1", name: "review" },
      {
        outcome: "completed",
        output: "Looks <good>.",
      },
    ),
    `<task_result task_id="task-1" task_name="review" status="completed">
Looks &lt;good&gt;.
</task_result>`,
  );
  assert.match(
    renderAgentTaskResult(
      { taskId: "task-1", name: "review" },
      { outcome: "failed", error: { code: "BROKEN", message: "Could not read." } },
    ),
    /status="failed" error_code="BROKEN">\nCould not read\./,
  );
  assert.match(
    renderAgentTaskResult({ taskId: "task-1", name: "review" }, { outcome: "cancelled", reason: "stopped" }),
    /status="cancelled">\nstopped/,
  );
});
