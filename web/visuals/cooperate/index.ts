import { defineVisual } from "../framework/types";
import meta from "./meta";
import Cooperate from "./Cooperate";
import { cooperateSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: cooperateSettings,
  component: Cooperate,
  about: [
    "Shows how much of a difficulty epoch's blocks any chosen set of template-building operators produced, measured against the one-third and one-half thresholds, together with the Bitcoin whitepaper (Section 11) confirmation count needed for 99.9% safety against a double-spend attack by that coalition.",
    "Operators are modelled by the same rule used on Home and Template providers: template providers (feeds sharing at least 80% of their distinct non-empty transaction sets in the epoch) are joined into one operator unit whenever their nodes pay the same identified pool (excluding unidentified payers and renter-chosen marketplaces). Names are labels from the pools paid, never proof of real-world ownership.",
    "The confirmation count is modelled under two strong assumptions: that the epoch's block share equals hashrate share, and that template builders also direct the hashrate (in practice, miners pointing at a pool or proxy could switch if a template builder attempted an attack). Blocks we could not place (not on our feeds, unidentified, or matching several providers) and miner-built blocks remain part of the 100% bar and are counted explicitly below.",
  ],
});
