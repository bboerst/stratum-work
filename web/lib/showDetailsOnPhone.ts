/** Ref for a page's template details panel. On a phone the panel takes the table's place in the page's flow, so a
 *  reader who scrolled down the table to pick a row would land somewhere inside it (or below it): bring its top into
 *  view when it opens. Wider screens show it beside the table, already in view. A module-level function, so React
 *  calls it only when the panel mounts, not on every render. */
export function showDetailsOnPhone(el: HTMLElement | null): void {
  if (el && window.matchMedia("(max-width: 767px)").matches) el.scrollIntoView({ block: "start" });
}
