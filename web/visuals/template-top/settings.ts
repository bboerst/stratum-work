import type { SettingsSchema } from "../framework/types";

export const templateTopSettings = {
  range: {
    type: "enum",
    label: "Range",
    default: "144",
    options: [
      { value: "36", label: "Last 36 blocks" },
      { value: "144", label: "Last 144 blocks" },
      { value: "504", label: "Last 504 blocks" },
    ],
    help: "Closed heights with hash-verified decodes ending at our latest decoded height.",
  },
  position: {
    type: "enum",
    label: "Position focus",
    default: "all",
    options: [
      { value: "all", label: "All (1, 3, 7, 15)" },
      { value: "1", label: "Position 1" },
      { value: "3", label: "Position 3" },
      { value: "7", label: "Position 7" },
      { value: "15", label: "Position 15" },
    ],
    help: "Compare all four verified top positions at once, or drill into one position with height and UTC hour-of-day dip distributions.",
  },
  sort: {
    type: "enum",
    label: "Sort feeds by",
    default: "divergence",
    options: [
      { value: "divergence", label: "Most divergence" },
      { value: "sets", label: "Most transaction sets" },
      { value: "median", label: "Lowest median fee rate" },
      { value: "coverage", label: "Highest decoded coverage" },
      { value: "name", label: "Feed name" },
    ],
    help: "Divergence ranks feeds by share of sets dipping below half our node's mempool rate or carrying an off-mempool transaction at position 1.",
  },
} as const satisfies SettingsSchema;
