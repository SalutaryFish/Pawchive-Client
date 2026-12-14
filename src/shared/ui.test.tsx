import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAppStore } from "../app/store";
import { Modal, Toaster, Toggle } from "./ui";

describe("Toggle", () => {
  it("toggles from the label row and exposes switch semantics", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Toggle
        checked={false}
        onChange={onChange}
        label="Autoplay next"
        description="Play the next item automatically."
      />,
    );

    const toggle = screen.getByRole("switch", { name: "Autoplay next" });
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByText("Autoplay next"));
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(
      <Toggle
        checked
        onChange={onChange}
        label="Autoplay next"
        description="Play the next item automatically."
      />,
    );
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });
});

describe("Modal", () => {
  it("limits Escape and Tab to the topmost dialog", () => {
    const closeFirst = vi.fn();
    const closeLast = vi.fn();
    const dialogs = (second: boolean) => (
      <>
        <Modal open title="First" onClose={closeFirst} />
        <Modal open={second} title="Last" onClose={closeLast} />
      </>
    );
    const { rerender } = render(dialogs(true));
    const first = screen.getByRole("dialog", { name: "First" });
    const focus = vi.spyOn(first, "focus");
    fireEvent.keyDown(window, { key: "Tab" });
    expect(focus).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeLast).toHaveBeenCalledOnce();
    expect(closeFirst).not.toHaveBeenCalled();
    rerender(dialogs(false));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeFirst).toHaveBeenCalledOnce();
  });

  it("returns focus to the opener after an auto-focused input unmounts", async () => {
    const view = (open: boolean) => (
      <>
        <button>Launch</button>
        <Modal open={open} title="Edit" onClose={vi.fn()}>
          <input autoFocus />
        </Modal>
      </>
    );
    const { rerender } = render(view(false));
    const opener = screen.getByText("Launch");
    opener.focus();
    rerender(view(true));
    expect(screen.getByRole("textbox")).toHaveFocus();
    rerender(view(false));
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

it("announces ordinary notifications politely and errors urgently", () => {
  useAppStore.setState({ toasts: [
    { id: "1", title: "Saved", kind: "success" },
    { id: "2", title: "Failed", kind: "error" },
  ] });
  render(<Toaster />);
  expect(screen.getByRole("status")).toHaveTextContent("Saved");
  expect(screen.getByRole("alert")).toHaveTextContent("Failed");
});
