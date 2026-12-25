import { defineVisual } from "../framework/types";
import meta from "./meta";
import TemplateTop from "./TemplateTop";
import { templateTopSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: templateTopSettings,
  component: TemplateTop,
  about: [
    "For each feed, the distribution (median and 25th–75th percentile interquartile range, in sat/vB on a log scale) of transaction own fee rates at hash-verified template positions 1, 3, 7, and 15 over closed heights, compared against our Bitcoin node's mempool ordered by ancestor score with unconfirmed ancestors inserted deepest-first.",
    "Every stored position is hash-verified against our recorded mempool: position 1 is merkle branch 0 itself, while positions 2–3, 4–7, and 8–15 are stored only when candidate transactions reproduce branches 1, 2, or 3 exactly. An undecoded level means only that our mempool candidates did not reproduce that merkle branch — never anything about the pool — so decoded coverage is always shown beside each feed. Feeds sharing a template provider show their provider's transaction ordering rather than independent selection.",
    "Positions 1–15 describe only the top of a template, never the minimum fee rate for next-block inclusion. Position-1 transactions absent from our mempool record are counted explicitly rather than dropped, reference timestamps come strictly from timeable (non-VPN) sources with block-time fallback, and divergence rates (<50% dip, <90% below, >110% above our node's mempool at the same height) are modelled thresholds.",
  ],
});
