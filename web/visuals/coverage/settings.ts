import type { SettingsSchema } from "../framework/types";

export const coverageSettings = {
  range: {
    type: "enum",
    label: "Range",
    default: "2016",
    options: [
      { value: "144", label: "Last 144 blocks" },
      { value: "2016", label: "Last 2,016 blocks" },
      { value: "10080", label: "Last 10,080 blocks" },
      { value: "all", label: "All history" },
    ],
    help: "Counted closed heights below our tip. All history starts at the earliest counted height.",
  },
  axis: {
    type: "enum",
    label: "Axis",
    default: "height",
    options: [
      { value: "height", label: "Block height" },
      { value: "time", label: "Time (UTC)" },
    ],
    help: "Block height (Bitcoin time) is the default; Time plots each bucket by its blocks' UTC header timestamps.",
  },
  sort: {
    type: "enum",
    label: "Order",
    default: "coverage",
    options: [
      { value: "coverage", label: "Most covered heights first" },
      { value: "gaps", label: "Most missing heights first" },
      { value: "name", label: "Feed name" },
    ],
  },
} as const satisfies SettingsSchema;
