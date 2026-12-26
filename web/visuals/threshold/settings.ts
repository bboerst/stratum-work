import type { SettingsSchema } from "../framework/types";

export const thresholdSettings = {
  minSets: {
    type: "enum",
    label: "Minimum sets per node",
    default: "500",
    options: [
      { value: "500", label: "≥ 500 sets (comparable feeds)" },
      { value: "50", label: "≥ 50 sets" },
      { value: "5", label: "≥ 5 sets (site rule)" },
    ],
    help: "Minimum distinct non-empty transaction sets on both nodes of a pair. The site groups template providers at 80% with ≥ 5 sets; ≥ 500 filters out noisy small-sample ratios at lower thresholds.",
  },
} as const satisfies SettingsSchema;
