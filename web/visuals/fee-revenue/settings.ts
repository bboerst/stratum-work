import type { SettingsSchema } from "../framework/types";

export const feeRevenueSettings = {
  window: {
    type: "enum",
    label: "Blocks",
    default: "144",
    options: [
      { value: "144", label: "Last 144 blocks" },
      { value: "2016", label: "Last 2,016 blocks" },
    ],
    help: "Each block is shown as a dot for 144 blocks; for 2,016, the range of the middle 80% and the median.",
  },
  unit: {
    type: "enum",
    label: "Difference in",
    default: "pct",
    options: [
      { value: "pct", label: "% of the block's fees" },
      { value: "sats", label: "sats" },
    ],
  },
} as const satisfies SettingsSchema;
