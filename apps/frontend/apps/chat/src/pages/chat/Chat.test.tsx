import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { expect, test, vi } from "vitest";

import { Chat } from "./Chat";

vi.mock("@repo/ai-elements/conversation", () => ({
  ChatSession: ({ externalRequest }: { externalRequest?: { id: string } }) => (
    <div data-testid="session-request">{externalRequest?.id}</div>
  ),
}));
vi.mock("../../components/AgentUILink", () => ({ AgentUILink: () => null }));

function LocationState() {
  const location = useLocation();
  return <output data-testid="location-state">{JSON.stringify(location.state)}</output>;
}

test("consumes the first-message request without publishing a second history refresh", async () => {
  render(
    <MemoryRouter
      initialEntries={[
        {
          pathname: "/platform/chat/conversations/cloud",
          state: {
            refreshConversationHistory: true,
            externalRequest: { id: "first-message", text: "hello" },
          },
        },
      ]}
    >
      <Routes>
        <Route
          path="/platform/chat/conversations/:id"
          element={
            <>
              <Chat />
              <LocationState />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

  expect(screen.getByTestId("session-request").textContent).toBe("first-message");
  await waitFor(() => expect(screen.getByTestId("location-state").textContent).toBe("null"));
  expect(screen.getByTestId("session-request").textContent).toBe("first-message");
});
