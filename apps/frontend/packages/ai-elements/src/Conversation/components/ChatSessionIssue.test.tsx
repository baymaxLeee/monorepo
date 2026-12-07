import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";

import { ChatSessionIssue } from "./ChatSessionIssue";

test("quota issues do not offer connection recovery or request retry", () => {
  render(
    <ChatSessionIssue
      issue={{ kind: "quota", message: "你的本月 AI token 额度已用完，请联系管理员调整额度。" }}
      onRecover={vi.fn()}
      onRetry={vi.fn()}
      onStop={vi.fn()}
    />,
  );

  expect(screen.getByRole("alert").textContent).toContain(
    "额度限制：你的本月 AI token 额度已用完，请联系管理员调整额度。",
  );
  expect(screen.queryByRole("button", { name: "恢复与同步" })).toBeNull();
  expect(screen.queryByRole("button", { name: "重试请求" })).toBeNull();
});
