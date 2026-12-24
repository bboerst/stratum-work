import type { VisualStatus } from "./types";
import { InfoTip } from "@/components/TouchTooltip";

// lab: early, not yet verified; beta: verified, still changing; stable: no badge (#338).
const STYLE: Record<Exclude<VisualStatus, "stable">, string> = {
  lab: "text-blue-600 dark:text-blue-400",
  beta: "text-amber-700 dark:text-amber-500",
};

export const STATUS_HELP: Record<Exclude<VisualStatus, "stable">, string> = {
  lab: "Early, not yet verified",
  beta: "Verified, still changing",
};

export function StatusBadge({
  status,
  className = "",
  interactive = true,
}: {
  status: VisualStatus;
  className?: string;
  /** Set false when placed inside an interactive element (e.g. a card link) so no button is nested inside <a>. */
  interactive?: boolean;
}) {
  if (status === "stable") return null;
  const cls = `border border-current px-1.5 text-[10px] font-medium uppercase leading-[15px] tracking-wide ${STYLE[status]} ${className}`;
  if (!interactive) {
    return (
      <span title={STATUS_HELP[status]} className={cls}>
        {status}
      </span>
    );
  }
  return (
    <InfoTip text={STATUS_HELP[status]} underline={false} className={cls}>
      {status}
    </InfoTip>
  );
}
