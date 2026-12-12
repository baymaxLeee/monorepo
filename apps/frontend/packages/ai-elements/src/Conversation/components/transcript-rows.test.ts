import { expect, test } from "vitest";

import type { ChatUIMessage } from "../lib/chat-message";
import { createTranscriptIndex } from "./transcript-rows";

const state = { busy: true, loading: false, footer: false };
const question: ChatUIMessage = { id: "user", role: "user", parts: [{ type: "text", text: "核对预算" }] };
function answer(text: string, parts: ChatUIMessage["parts"] = []): ChatUIMessage {
  return { id: "assistant", role: "assistant", parts: [{ type: "text", text }, ...parts] };
}

test("text deltas retain the virtualizer key accessor and only a structural change invalidates it", () => {
  const project = createTranscriptIndex();
  const history: ChatUIMessage[] = [];
  const empty = project(history, [question, answer("")], state);
  const text = project(history, [question, answer("核对")], state);
  expect(text.getItemKey).toBe(empty.getItemKey);
  expect(text.at(1)).toMatchObject({ kind: "message", pending: false });
  expect(empty.at(1)).toMatchObject({ kind: "message", pending: true });
  expect(text.at(0)).toBe(empty.at(0));
  const tool = (toolCallId: string) =>
    answer("核对", [{ type: "tool-list_agents", toolCallId, state: "input-available", input: {} }]);
  const added = project(history, [question, tool("one")], state);
  const replaced = project(history, [question, tool("two")], state);
  expect(added.getItemKey).not.toBe(text.getItemKey);
  expect(replaced.getItemKey).not.toBe(added.getItemKey);
  expect(added.getItemKey(2)).toBe("assistant:tool:one");
  expect(replaced.getItemKey(2)).toBe("assistant:tool:two");
  expect(project(history, [question, tool("two")], state).getItemKey).toBe(replaced.getItemKey);
});

test("older pages and replaced branches do not mutate already published row snapshots", () => {
  const project = createTranscriptIndex();
  const messages = [question, answer("回复")];
  const initial = project([], messages, state);
  const history = [{ ...question, id: "first" }];
  const older = project(history, messages, state);
  const changed = project(history, [{ ...question, id: "branch" }, messages[1]], state);
  expect(initial.getItemKey(0)).toBe("message:user");
  expect(older.getItemKey(0)).toBe("message:first");
  expect(older.getItemKey(2)).toBe("reply:user");
  expect(changed.getItemKey(2)).toBe("reply:branch");
  expect(older.at(1)).toMatchObject({ message: question });
});
