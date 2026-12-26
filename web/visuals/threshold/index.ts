import { defineVisual } from "../framework/types";
import meta from "./meta";
import Threshold from "./Threshold";
import { thresholdSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: thresholdSettings,
  component: Threshold,
  about: [
    "Each vertical tick in the top strip is a pair of (feed, pool paid) nodes in the selected difficulty epoch, placed by the share of the smaller node's distinct non-empty transaction sets that both received identically. Dragging the line (or using the arrow keys) changes the threshold: every comparable pair at or to the right of the line joins into one template provider, providers whose nodes pay the same identified pool join into one modelled operator unit, and the step bar below recounts the fewest units strictly above 50% of the epoch's blocks.",
    "By default, both nodes in a pair must have at least 500 distinct non-empty transaction sets in the epoch so tiny nodes cannot produce noisy small-sample ratios at low thresholds. The site's own template-provider grouping uses 80% with at least 5 sets per node; open Settings to switch to ≥ 5 sets and compare directly. Above 80%, a multi-pool provider's blocks split along each paid pool's block counts, while same-pool feeds stay joined as one modelled operator.",
    "The plateau where the 80% operator count holds depends on that epoch's block distribution and our collection coverage. Unplaced blocks (pools not on our feeds, unidentified coinbases, and ambiguous multi-provider matches) are counted as on Template providers and reported alongside. Shared transaction sets show identical template work, never shared ownership or operator identity.",
  ],
});
