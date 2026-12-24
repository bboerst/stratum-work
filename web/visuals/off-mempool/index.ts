import { defineVisual } from "../framework/types";
import meta from "./meta";
import OffMempool from "./OffMempool";
import { offMempoolSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: offMempoolSettings,
  component: OffMempool,
  about: [
    "For each active-chain block, the share of its non-coinbase transactions that our Bitcoin node never had in its mempool before the block connected. The default view groups blocks by template provider (the same rule as the Template providers page), because the share reflects whoever chose the block's transactions rather than the brand on the coinbase. Switch to By height in Settings to see blocks in order with difficulty epochs and record gaps.",
    "What is shown today is the combined total never in our node's mempool, because per-transaction relay-policy classification is not yet stored in the database. Where a provider's share is large, almost all of those transactions fail Bitcoin Core's default relay policy (mostly zero-fee transactions with a dust output, and their descendants) rather than being transactions our node missed. Once per-transaction classification is stored, this view will split out a lower-bound 'below default relay policy' count from the remainder (a block-only check under-counts some refusals such as cluster limits, and the remainder is not established to be private submissions).",
    "Blocks before the mempool recorder started, missed blocks, unchecked rows, the 6 blocks after any gap or resync, and coinbase-only blocks are shown as no data, never as 0%. Hover or tap a dot to see the block's miner, counts, and off-mempool transaction positions.",
  ],
});
