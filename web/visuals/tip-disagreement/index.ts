import { defineVisual } from "../framework/types";
import meta from "./meta";
import TipDisagreement from "./TipDisagreement";
import { tipDisagreementSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: tipDisagreementSettings,
  component: TipDisagreement,
  about: [
    "Each row is a pool across recent blocks of our active chain, read over every collector connection to that pool rather than only the single shown stream. Solid tracks show heights where a pool had two or more timeable connections; dashed tracks mark pools with one timeable connection (which can only show same-connection reversions, not cross-connection lag); gaps are heights where we received no Bitcoin templates from that pool.",
    "A mark flags a height where a connection received a fresh template on a previous Bitcoin block (height h − 1) or a competing stale Bitcoin parent after that connection itself had already received work for height h (a reversion), or at least 2 seconds after another timeable connection of the same pool had moved to height h (old-tip lag). The 2-second cutoff is a modelled threshold separating persistent old-tip work from ordinary block-transition propagation spread; all filtered templates are counted in the footer.",
    "Delayed deliveries (exact non-empty copies already received by another timeable connection of the same pool before it moved on), stuck re-sends (same job or non-advancing ntime without clean_jobs), reconnect catch-up jobs (a new extranonce1 session), and templates whose parent is not a known Bitcoin block in our database (other chains, or unrecorded / never-appeared blocks shown on the Forks page) are excluded from disagreement counts. VPN connections never enter timing comparisons and never report a lag duration; only intra-connection reversions on a VPN connection appear, drawn hollow and marked untimed. Connections are named only by per-pool letters (a, b, …). Why two connections disagreed (for example, different pool servers or delayed block propagation) is not directly observed.",
  ],
});
