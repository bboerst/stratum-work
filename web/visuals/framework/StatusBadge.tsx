import type { VisualStatus } from "./types";

// lab: early, not yet verified; beta: verified, still changing; stable: no badge (#338).
const STYLE: Record<Exclude<VisualStatus, "stable">, string> = {
  lab: "text-violet-600 dark:text-violet-400",
  beta: "text-amber-700 dark:text-amber-500",
};

export const STATUS_HELP: Record<Exclude<VisualStatus, "stable">, string> = {
  lab: "Early, not yet verified",
  beta: "Verified, still changing",
};

export function StatusBadge({ status, className = "" }: { status: VisualStatus; className?: string }) {
  if (status === "stable") return null;
  return (
    <span
      title={STATUS_HELP[status]}
      className={`rounded border border-current px-1 text-[10px] font-medium leading-[15px] ${STYLE[status]} ${className}`}
    >
      {status}
    </span>
  );
}
