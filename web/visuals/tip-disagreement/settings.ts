import type { SettingsSchema } from "../framework/types";

export const tipDisagreementSettings = {
  window: {
    type: "enum",
    label: "Blocks",
    default: "24",
    options: [
      { value: "24", label: "Last 24 blocks" },
      { value: "72", label: "Last 72 blocks" },
      { value: "144", label: "Last 144 blocks" },
    ],
  },
  sort: {
    type: "enum",
    label: "Order",
    default: "affected",
    options: [
      { value: "affected", label: "Most blocks affected first" },
      { value: "lag", label: "Longest lag first" },
      { value: "pool", label: "By pool name" },
    ],
  },
  showQuiet: {
    type: "boolean",
    label: "Show pools with no disagreements",
    default: true,
    help: "Keep pools with zero disagreements in view so connection coverage stays visible.",
  },
} as const satisfies SettingsSchema;
