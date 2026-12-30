import { defineVisual } from "../framework/types";
import meta from "./meta";
import DeliverySpread from "./DeliverySpread";
import { deliverySpreadSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: deliverySpreadSettings,
  component: DeliverySpread,
  about: [
    "For each pool with two or more direct collector connections, this visual measures how far apart in time those connections receive the pool's first new-block template (clean_jobs = true, on a known Bitcoin parent) at each mined height. Filled dots mark heights where all direct connections received the exact same template copy; hollow dots mark heights where they received different templates.",
    "Across two separate collector machines, routine steady-state chrony clock uncertainty is ~13–16 ms (shown as the ±15 ms shaded band), and rare transient clock steps can briefly exceed it. Differences inside that band are not meaningful across machines. Same-site mode compares only replicas at the same collection site, removing cross-site propagation delay; cross-site mode compares connections at different sites.",
    "Observed mode uses kernel receive times (SO_TIMESTAMPNS) as recorded. Latency-adjusted mode (−RTT/2, modelled) subtracts each connection's half-RTT estimate to approximate emission time; this assumes a symmetric network path and can lag for ~15–20 minutes after connect/reconnect while the kernel RTT estimate settles. Connections routed through a VPN exit never enter timing comparisons and are counted only as excluded coverage.",
  ],
});
