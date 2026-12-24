import type { SettingsSchema } from "../framework/types";

export const offMempoolSettings = {
  view: {
    type: "enum",
    label: "View",
    default: "provider",
    options: [
      { value: "provider", label: "By template provider" },
      { value: "height", label: "By height" },
    ],
    help: "Template provider groups blocks by who builds the templates. Height plots every block in order with difficulty epochs and record gaps.",
  },
  range: {
    type: "enum",
    label: "Range",
    default: "1e",
    options: [
      { value: "1e", label: "2,016 blocks" },
      { value: "6e", label: "12,096 blocks" },
      { value: "26e", label: "52,416 blocks" },
      { value: "all", label: "All history" },
    ],
    help: "Whole difficulty epochs (2,016 blocks) below our tip. Blocks before the mempool recorder started have no data.",
  },
} as const satisfies SettingsSchema;
