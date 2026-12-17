// Clicks in a rendered note (Task 3e): one handler for the whole of it (the note, a property, a backlink, a preview).
// A plain click on a link to a note opens it here, at its heading or block; a footnote scrolls; a code block's Copy
// and Wrap work. A click with a modifier, or on a link to the web, is the browser's (a new tab).
import type { MouseEvent } from "react";
import { openNote } from "./current.ts";

/** Bring a target into view and mark it for a moment, so the eye finds it. */
export function reveal(target: Element): void {
  target.scrollIntoView({ block: "start" });
  target.classList.remove("is-target");
  target.getBoundingClientRect(); // a layout between the two: the mark's animation starts again
  target.classList.add("is-target");
}

export const HOLD_MS = 4000; // ms a jump keeps its target in view while the note fills in

/** Keep a target just jumped to in view while what is above it fills in (embeds read after the note, images without a
 * written size): each time `root` changes size, scroll to it again (audit L9). It lets go at the reader's first own
 * move (a wheel, a touch, a key, a press), after `HOLD_MS`, or when the returned function is called. */
export function holdInView(root: Element, target: Element): () => void {
  const moves = ["wheel", "touchstart", "keydown", "pointerdown"] as const;
  let held = true;
  const observer = new ResizeObserver(() => {
    if (held && target.isConnected) target.scrollIntoView({ block: "start" });
  });
  const stop = () => {
    if (!held) return;
    held = false;
    observer.disconnect();
    window.clearTimeout(timer);
    for (const move of moves) window.removeEventListener(move, stop, true);
  };
  const timer = window.setTimeout(stop, HOLD_MS);
  for (const move of moves) window.addEventListener(move, stop, { capture: true, passive: true });
  observer.observe(root);
  return stop;
}

const COPIED_FOR = 1500; // ms the Copy button says it copied

/** Copy a code block's text (the line numbers are drawn by CSS, so they aren't in it). */
function copyCode(button: HTMLElement): void {
  const code = button.closest(".code-block")?.querySelector("code");
  if (code === null || code === undefined) return;
  // the button's text changes, which a screen reader doesn't announce: the note's status line says it too (audit L10)
  const status = button.closest(".markdown")?.querySelector(".note-announce") ?? document.querySelector(".note-announce");
  const say = (text: string) => {
    button.textContent = text;
    if (status !== null) status.textContent = text === "Copied" ? "Code copied" : "The code couldn't be copied";
    window.setTimeout(() => {
      button.textContent = "Copy";
      if (status !== null) status.textContent = "";
    }, COPIED_FOR);
  };
  navigator.clipboard.writeText(code.textContent).then(
    () => {
      say("Copied");
    },
    () => {
      say("Copy failed");
    },
  );
}

function toggleWrap(button: HTMLElement): void {
  const block = button.closest(".code-block");
  if (block === null) return;
  const wrapped = block.classList.toggle("is-wrapped");
  button.setAttribute("aria-pressed", String(wrapped));
}

/** Handle a click inside `root`. A click another handler took, or one in a portal drawn elsewhere (a preview, whose
 * React events still pass through here), is left alone. Returns whether it opened a note. */
export function handleNoteClick(event: MouseEvent, root: HTMLElement | null): boolean {
  if (root === null || event.defaultPrevented || event.button !== 0) return false;
  const target = event.target as Element;
  if (!root.contains(target)) return false;
  const action = target.closest<HTMLElement>("button[data-action]");
  if (action !== null) {
    if (action.dataset.action === "copy") copyCode(action);
    if (action.dataset.action === "wrap") toggleWrap(action);
    return false;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const link = target.closest("a");
  if (link === null) return false;
  const dest = link.getAttribute("data-note");
  if (dest !== null) {
    event.preventDefault();
    openNote(dest, { anchor: link.getAttribute("data-anchor") });
    return true;
  }
  const href = link.getAttribute("href");
  if (href?.startsWith("#") === true) {
    event.preventDefault(); // a footnote: the page's own URL stays the note's
    const found = root.querySelector(`[id="${CSS.escape(href.slice(1))}"]`);
    if (found !== null) reveal(found);
  }
  return false;
}
