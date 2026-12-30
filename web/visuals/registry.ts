import type { VisualDefinition, VisualMeta } from "./framework/types";
import poolClocks from "./pool-clocks/meta";
import feeRevenue from "./fee-revenue/meta";
import connections from "./connections/meta";
import offMempool from "./off-mempool/meta";
import coverage from "./coverage/meta";
import templateTop from "./template-top/meta";
import cooperate from "./cooperate/meta";
import threshold from "./threshold/meta";
import versionBits from "./version-bits/meta";
import coinbaseIdentity from "./coinbase-identity/meta";
import deliverySpread from "./delivery-spread/meta";
import tipDisagreement from "./tip-disagreement/meta";

// Every visual, registered twice on purpose: its meta (title, icon, category: what the navigation lists on every
// page) and a loader for its code, which only /v/<id> runs. `npm run new-visual` adds both lines.
export const visuals: VisualMeta[] = [poolClocks, feeRevenue, connections, offMempool, coverage, templateTop, cooperate, threshold, versionBits, coinbaseIdentity, deliverySpread, tipDisagreement];

// Typed loosely here on purpose: each definition is checked against its own settings schema where it's defined.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loader = () => Promise<{ default: VisualDefinition<any> }>;
export const visualLoaders: Record<string, Loader> = {
  "pool-clocks": () => import("./pool-clocks"),
  "fee-revenue": () => import("./fee-revenue"),
  "connections": () => import("./connections"),
  "off-mempool": () => import("./off-mempool"),
  "coverage": () => import("./coverage"),
  "template-top": () => import("./template-top"),
  "cooperate": () => import("./cooperate"),
  "threshold": () => import("./threshold"),
  "version-bits": () => import("./version-bits"),
  "coinbase-identity": () => import("./coinbase-identity"),
  "delivery-spread": () => import("./delivery-spread"),
  "tip-disagreement": () => import("./tip-disagreement"),
};

export function findVisual(id: string): VisualMeta | undefined {
  return visuals.find((v) => v.id === id);
}
