import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { expect, test, vi } from "vitest";

import { ShotTitle } from "./ShotTitle";

test("editing a shot title cancels on Escape and saves once on Enter", async () => {
  const persist = vi.fn(async (_id: string, title: string) => title);
  function Shot() {
    const [name, setName] = useState("Opening");
    return (
      <ShotTitle
        index={0}
        shotId="shot-1"
        name={name}
        onRename={async (id, name) => {
          const saved = await persist(id, name);
          setName(saved);
          return saved;
        }}
      />
    );
  }
  render(<Shot />);
  const edit = () => {
    fireEvent.click(screen.getByRole("button", { name: /Opening/ }));
    const field = screen.getByRole("textbox");
    field.focus();
    fireEvent.change(field, { target: { value: "New title" } });
    return field;
  };
  fireEvent.keyDown(edit(), { key: "Escape" });
  expect(persist).not.toHaveBeenCalled();
  fireEvent.keyDown(edit(), { key: "Enter" });
  await waitFor(() => expect(screen.getByRole("button", { name: /New title/ }).hasAttribute("disabled")).toBe(false));
  expect(persist).toHaveBeenCalledExactlyOnceWith("shot-1", "New title");
});
