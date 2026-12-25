import { defineVisual } from "../framework/types";
import meta from "./meta";
import Coverage from "./Coverage";
import { coverageSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: coverageSettings,
  component: Coverage,
  about: [
    "Shows which closed Bitcoin block heights our collectors gathered non-empty templates for, across all feeds (top bar) and per feed below. A gap on the All feeds bar marks heights where no feed had a collected non-empty template (a collection-wide outage or uncounted height); a gap on one feed's bar while All feeds is covered points to that feed's collector session or endpoint.",
    "Counts come from the per-height transaction-set summary tables (template_set_heights and template_set_feeds), aggregated across all payout pools a feed's coinbases named at each height. Because those tables record non-empty templates building on the active chain's parent block inside each height's receive window, a height where a feed sent only empty templates (or built only on another parent) appears here as a 1-height non-empty gap rather than necessarily a disconnect.",
    "Rows are feeds (our collector label for each pool endpoint), not template providers or operators. Closed heights are counted once their 2-hour receive window closes, so the newest dozen or so blocks below our tip are not yet included. Click any row to inspect exact gap intervals and UTC timestamps.",
  ],
});
