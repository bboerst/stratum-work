import type { SettingsSchema } from "../framework/types";

export const versionBitsSettings = {
  range: {
    type: "enum",
    label: "Blocks",
    default: "26e",
    options: [
      { value: "6e", label: "Last 12,096 blocks" },
      { value: "26e", label: "Last 52,416 blocks" },
      { value: "all", label: "All stored blocks" },
    ],
    help: "How many 2,016-block difficulty epochs the trend strip covers.",
  },
  sort: {
    type: "enum",
    label: "Order pools by",
    default: "special",
    options: [
      { value: "special", label: "31-value block share" },
      { value: "blocks", label: "Most blocks" },
      { value: "boundary", label: "Boundary masks" },
      { value: "top4", label: "Top 4 bits" },
      { value: "single_low", label: "Single low bit" },
    ],
  },
  minBlocks: {
    type: "enum",
    label: "Pool rows",
    default: "20",
    options: [
      { value: "1", label: "All pools" },
      { value: "5", label: "≥ 5 blocks" },
      { value: "20", label: "≥ 20 blocks" },
    ],
    help: "Pools with fewer blocks in the selected epoch are grouped into a 'Smaller pools' row rather than dropped.",
  },
} as const satisfies SettingsSchema;
