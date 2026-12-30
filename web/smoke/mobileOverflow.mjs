// Mobile horizontal-overflow regression check for web/smoke/run.mjs.
//
// Catches two classes of narrow-viewport layout regressions (default 360x800, inside @media (max-width: 700px)):
//   1. Document-level horizontal overflow (documentElement.scrollWidth > clientWidth + tolerance).
//   2. Visible table headers (th / [role="columnheader"]) not inside an intentionally scrollable container
//      (overflow-x: auto|scroll) that clip or overflow past their own box, a non-scrollable clipping ancestor,
//      or the viewport.

export const MOBILE_VIEWPORT = { width: 360, height: 800 };
export const MOBILE_OVERFLOW_TOLERANCE_PX = 1;

// Routes exempt from the mobile horizontal-overflow check. Each entry needs a reason; keep this list empty or minimal.
export const MOBILE_OVERFLOW_ALLOW = [
  // { match: /^\/example(\/|$)/, reason: "why horizontal overflow is expected on this route" },
];

/** True when a route path (query string stripped) is explicitly allowlisted from the mobile overflow check. */
export function isMobileOverflowAllowed(routePath, allowlist = MOBILE_OVERFLOW_ALLOW) {
  const pathname = String(routePath).split("?")[0];
  return allowlist.some((entry) => entry.match.test(pathname));
}

/**
 * Browser-side DOM measurement function; must remain self-contained so Playwright can serialize it into
 * `page.evaluate(collectMobileOverflow, MOBILE_OVERFLOW_TOLERANCE_PX)`.
 */
export function collectMobileOverflow(tolerancePx = 1) {
  const docEl = document.documentElement;
  const viewportWidth = docEl.clientWidth;
  const docScrollWidth = docEl.scrollWidth;

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "LINK", "META", "TITLE", "HEAD"]);
  const SVG_NS = "http://www.w3.org/2000/svg";

  const round1 = (n) => Math.round(n * 10) / 10;

  const describeElement = (el) => {
    const tag = (el.tagName || "el").toLowerCase();
    const id = el.id ? `#${el.id}` : "";
    let cls = "";
    if (el.classList && el.classList.length) {
      cls = Array.from(el.classList)
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join("");
    } else if (typeof el.className === "string" && el.className.trim()) {
      cls = el.className
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join("");
    }
    return `${tag}${id}${cls}`;
  };

  const compactText = (el) => (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);

  const isVisuallyHidden = (style, rect, el) => {
    if (!style || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
      return true;
    }
    if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clipPath === "inset(50%)") {
      return true;
    }
    if (rect.height <= 0 || (rect.width <= 0 && (el.scrollWidth || 0) <= 0)) {
      return true;
    }
    return false;
  };

  const depthOf = (el) => {
    let d = 0;
    for (let cur = el.parentElement; cur; cur = cur.parentElement) d++;
    return d;
  };

  const docOffenders = [];
  if (docScrollWidth > viewportWidth + tolerancePx && document.body) {
    for (const el of document.body.querySelectorAll("*")) {
      const tag = el.tagName || "";
      if (SKIP_TAGS.has(tag)) continue;
      if (el.namespaceURI === SVG_NS && tag.toLowerCase() !== "svg") continue;

      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (isVisuallyHidden(style, rect, el)) continue;

      // Skip elements whose horizontal overflow is contained by a clipping or scrolling ancestor.
      let containedByAncestor = false;
      if (style.position !== "fixed") {
        for (let anc = el.parentElement; anc && anc !== docEl; anc = anc.parentElement) {
          const ox = getComputedStyle(anc).overflowX;
          if (ox === "hidden" || ox === "clip" || ox === "auto" || ox === "scroll") {
            containedByAncestor = true;
            break;
          }
        }
      }
      if (containedByAncestor) continue;

      const scrollWidth = el.scrollWidth || 0;
      const clientWidth = el.clientWidth || 0;
      const overflowVisible = !style.overflowX || style.overflowX === "visible";
      const effectiveRight = overflowVisible ? Math.max(rect.right, rect.left + scrollWidth) : rect.right;

      if (effectiveRight > viewportWidth + tolerancePx || rect.left < -tolerancePx) {
        docOffenders.push({
          selector: describeElement(el),
          text: compactText(el),
          left: round1(rect.left),
          right: round1(rect.right),
          width: round1(rect.width),
          clientWidth: Math.round(clientWidth),
          scrollWidth: Math.round(scrollWidth),
          effectiveRight: round1(effectiveRight),
          depth: depthOf(el),
        });
      }
    }
    docOffenders.sort((a, b) => b.effectiveRight - a.effectiveRight || b.depth - a.depth);
  }

  const clippedHeaders = [];
  for (const el of document.querySelectorAll('th, [role="columnheader"]')) {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (isVisuallyHidden(style, rect, el)) continue;

    let inScrollableContainer = false;
    let hiddenByCollapsedAncestor = false;
    let clipLeft = -Infinity;
    let clipRight = Infinity;
    let clipSelector = null;
    let clipLeftSelector = null;

    if (style.position !== "fixed") {
      for (let anc = el.parentElement; anc && anc !== docEl; anc = anc.parentElement) {
        const ancStyle = getComputedStyle(anc);
        const ox = ancStyle.overflowX;
        const oy = ancStyle.overflowY;
        const ancRect = anc.getBoundingClientRect();

        if (((oy === "hidden" || oy === "clip") && ancRect.height <= 0) ||
            ((ox === "hidden" || ox === "clip") && ancRect.width <= 0)) {
          hiddenByCollapsedAncestor = true;
          break;
        }
        if (ox === "auto" || ox === "scroll") {
          inScrollableContainer = true;
          break;
        }
        if (ox === "hidden" || ox === "clip") {
          if (ancRect.right < clipRight) {
            clipRight = ancRect.right;
            clipSelector = describeElement(anc);
          }
          if (ancRect.left > clipLeft) {
            clipLeft = ancRect.left;
            clipLeftSelector = describeElement(anc);
          }
        }
      }
    }
    if (hiddenByCollapsedAncestor || inScrollableContainer) continue;

    const scrollWidth = el.scrollWidth || 0;
    const clientWidth = el.clientWidth || 0;
    const overflowVisible = !style.overflowX || style.overflowX === "visible";
    const effectiveRight = overflowVisible ? Math.max(rect.right, rect.left + scrollWidth) : rect.right;

    const reasons = [];
    if (rect.right > viewportWidth + tolerancePx) {
      reasons.push(`right ${round1(rect.right)}px > viewport ${viewportWidth}px`);
    } else if (effectiveRight > viewportWidth + tolerancePx) {
      reasons.push(`content right ${round1(effectiveRight)}px > viewport ${viewportWidth}px`);
    }
    if (rect.left < -tolerancePx) {
      reasons.push(`left ${round1(rect.left)}px < 0px`);
    }
    if (clipSelector) {
      if (rect.right > clipRight + tolerancePx) {
        reasons.push(`right ${round1(rect.right)}px > ${clipSelector} right ${round1(clipRight)}px`);
      } else if (effectiveRight > clipRight + tolerancePx) {
        reasons.push(`content right ${round1(effectiveRight)}px > ${clipSelector} right ${round1(clipRight)}px`);
      }
    }
    if (clipLeftSelector && rect.left < clipLeft - tolerancePx) {
      reasons.push(`left ${round1(rect.left)}px < ${clipLeftSelector} left ${round1(clipLeft)}px`);
    }
    if (scrollWidth > clientWidth + tolerancePx) {
      reasons.push(`scrollWidth ${Math.round(scrollWidth)}px > clientWidth ${Math.round(clientWidth)}px`);
    }

    if (reasons.length) {
      clippedHeaders.push({
        selector: describeElement(el),
        text: compactText(el),
        left: round1(rect.left),
        right: round1(rect.right),
        width: round1(rect.width),
        clientWidth: Math.round(clientWidth),
        scrollWidth: Math.round(scrollWidth),
        effectiveRight: round1(effectiveRight),
        clipLeft: Number.isFinite(clipLeft) ? round1(clipLeft) : null,
        clipRight: Number.isFinite(clipRight) ? round1(clipRight) : null,
        clipSelector,
        reasons,
      });
    }
  }

  return {
    viewportWidth,
    docScrollWidth,
    docOffenders: docOffenders.slice(0, 5),
    clippedHeaders,
  };
}

/** Format a measurement from `collectMobileOverflow()` into actionable failure messages (empty when clean). */
export function evaluateMobileOverflow(measurement, tolerancePx = MOBILE_OVERFLOW_TOLERANCE_PX) {
  const errs = [];
  const { viewportWidth, docScrollWidth, docOffenders = [], clippedHeaders = [] } = measurement;

  if (docScrollWidth > viewportWidth + tolerancePx) {
    const worst = docOffenders[0];
    const detail = worst
      ? ` (worst: ${worst.selector}${worst.text ? ` "${worst.text}"` : ""} right=${worst.effectiveRight}px)`
      : "";
    errs.push(
      `mobile overflow at ${viewportWidth}px: document scrollWidth ${docScrollWidth}px > clientWidth ${viewportWidth}px${detail}`,
    );
  }

  const maxHeaders = 3;
  for (const h of clippedHeaders.slice(0, maxHeaders)) {
    const label = h.text ? ` "${h.text}"` : "";
    errs.push(`mobile clipped header at ${viewportWidth}px: ${h.selector}${label} (${h.reasons.join("; ")})`);
  }
  if (clippedHeaders.length > maxHeaders) {
    errs.push(`mobile clipped headers at ${viewportWidth}px: +${clippedHeaders.length - maxHeaders} more`);
  }

  return errs;
}
