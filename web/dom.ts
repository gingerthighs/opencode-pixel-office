const keyOf = (n: Element | null) => (n as HTMLElement | null)?.dataset?.id ?? (n as HTMLElement | null)?.dataset?.sessionId;

/** Keep focus and click targets stable while the content changes. */
export function swap(container: HTMLElement, nodes: HTMLElement[]) {
  const html = nodes.map((n) => n.outerHTML).join("");
  if (container.innerHTML === html) return;
  // a button replaced between press and release never gets its click; the next refresh catches up
  if (container.querySelector("button:active")) return;
  const active = document.activeElement;
  const key = active && container.contains(active) ? keyOf(active) : undefined;
  container.replaceChildren(...nodes);
  if (key === undefined) return;
  for (const b of container.querySelectorAll<HTMLElement>("button")) {
    if (keyOf(b) === key) return b.focus({ preventScroll: true });
  }
}
