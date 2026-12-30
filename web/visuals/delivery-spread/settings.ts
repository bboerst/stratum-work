import type { SettingsSchema } from "../framework/types";

export const deliverySpreadSettings = {
  window: {
    type: "enum",
    label: "Blocks",
    default: "72",
    options: [
      { value: "24", label: "Last 24 blocks" },
      { value: "72", label: "Last 72 blocks" },
      { value: "144", label: "Last 144 blocks" },
    ],
    help: "Mined Bitcoin heights ending at our active-chain tip.",
  },
  scope: {
    type: "enum",
    label: "Connections",
    default: "all",
    options: [
      { value: "all", label: "All direct connections" },
      { value: "same_site", label: "Same-site pairs" },
      { value: "cross_site", label: "Cross-site pairs" },
    ],
    help: "Compare all direct connections of a pool, only replicas at the same collection site, or only pairs across sites.",
  },
  timing: {
    type: "enum",
    label: "Timing",
    default: "raw",
    options: [
      { value: "raw", label: "Observed arrival (raw)" },
      { value: "adj", label: "Latency adjusted (−RTT/2, modelled)" },
    ],
    help: "Raw uses kernel receive times as recorded; latency adjusted subtracts each connection's half-RTT estimate (assumes a symmetric path).",
  },
  sort: {
    type: "enum",
    label: "Order",
    default: "spread",
    options: [
      { value: "spread", label: "Largest median spread" },
      { value: "consistency", label: "Most consistent leader" },
      { value: "name", label: "Feed name" },
    ],
  },
} as const satisfies SettingsSchema;
