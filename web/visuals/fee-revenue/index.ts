import { defineVisual } from "../framework/types";
import meta from "./meta";
import FeeRevenue from "./FeeRevenue";
import { feeRevenueSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: feeRevenueSettings,
  component: FeeRevenue,
  about: [
    "At each block, each template provider's latest template received before the block arrived is what it would have been paid had its work found that block: its coinbase pays the subsidy plus the fees of the transactions it chose. Each is compared with the median provider's at the same block, as a share of that median's fees, so busy and quiet blocks weigh the same.",
    "A provider whose templates refresh slowly, or that leaves well-paying transactions out, sits left of zero; one carrying transactions that pay more in-band (including ones other nodes don't relay) sits right. Payments outside the block (accelerators, side deals) never appear in the coinbase: a provider paid that way shows less here, not more.",
    "Feeds that share a template provider (docs/methodology.md, \"Template providers\") count as one row, named by the first of its feeds (\"+N\" for the others); the pools its templates pay are in the row's hover. Templates received through VPN collector sessions are left out: their receive times include a tunnel.",
  ],
});
