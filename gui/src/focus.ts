// Focus helpers for the Undo toast of a discarded draft.

export const TOAST_ID = "mash-toast";

// Give the focus back to the place where the user discarded a draft, but only
// when the focus is in the toast or is lost (on the page body). A user who
// moved the focus to a different place keeps it there. The check occurs now,
// before the toast closes. The focus moves after the next render, so that a
// restored draft text is in the text box.
export function focusIfLost(focus: () => void) {
  const active = document.activeElement;
  const toast = document.getElementById(TOAST_ID);
  if (!active || active === document.body || !!toast?.contains(active)) requestAnimationFrame(focus);
}

// Move the focus after the next render. For a mouse discard: the button that
// the user clicked goes away.
export function focusSoon(focus: () => void) {
  requestAnimationFrame(focus);
}
