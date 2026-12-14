import type { KeyboardEvent } from "react";

/** Activate a clickable non-button element with Enter or Space. */
export function activate(
  event: KeyboardEvent<HTMLElement>,
  action: () => void,
) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

/** Shared modal portals sit above the image viewer, in DOM order. */
export function topModalDialog(): Element | undefined {
  const dialogs = document.querySelectorAll('[data-modal-open="true"] > [role="dialog"]');
  return dialogs[dialogs.length - 1];
}
