import type { SettingsSchema } from "../framework/types";

// Epoch selection is driven dynamically by the epochs available in /api/template-providers, so it lives inline in the
// visual's toolbar rather than as a static enum setting.
export const cooperateSettings = {} as const satisfies SettingsSchema;
