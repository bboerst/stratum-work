import type { SettingsSchema } from "../framework/types";

export const connectionsSettings = {
  window: {
    type: "enum",
    label: "Blocks",
    default: "144",
    options: [
      { value: "144", label: "Last 144 blocks" },
      { value: "1008", label: "Last 1,008 blocks" },
    ],
  },
  sort: {
    type: "enum",
    label: "Order",
    default: "host",
    options: [
      { value: "host", label: "By host" },
      { value: "ends", label: "Most ended connections first" },
      { value: "rtt", label: "Shortest round trip first" },
    ],
  },
} as const satisfies SettingsSchema;
