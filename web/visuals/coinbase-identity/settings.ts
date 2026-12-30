import type { SettingsSchema } from "../framework/types";

export const coinbaseIdentitySettings = {
  window: {
    type: "enum",
    label: "Window",
    default: "30",
    options: [
      { value: "7", label: "Last 7 days" },
      { value: "30", label: "Last 30 days" },
      { value: "60", label: "Last 60 days" },
      { value: "90", label: "Last 90 days" },
    ],
    help: "Receive-time span shown per view; use Older / Newer controls to step into earlier history.",
  },
  changedOnly: {
    type: "boolean",
    label: "Changed only",
    default: false,
    help: "Show only feeds whose coinbase identity switched over time or disagreed across connections.",
  },
  sort: {
    type: "enum",
    label: "Order",
    default: "changes",
    options: [
      { value: "changes", label: "Most changes first" },
      { value: "name", label: "Feed name" },
      { value: "templates", label: "Most templates first" },
    ],
  },
} as const satisfies SettingsSchema;
