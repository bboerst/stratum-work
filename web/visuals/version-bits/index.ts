import { defineVisual } from "../framework/types";
import meta from "./meta";
import VersionBits from "./VersionBits";
import { versionBitsSettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: versionBitsSettings,
  component: VersionBits,
  about: [
    "BIP320 reserves 16 bits of the block header's 32-bit version field (bits 13–28, extracted as r = (nVersion >>> 13) & 0xffff) for general-purpose version rolling. If miners sampled those 16 bits uniformly, any single value would appear on 1 in 65,536 blocks (0.0015%), and 31 specific values together on 0.047% of blocks.",
    "In observed active-chain blocks, three exact value classes account for roughly a quarter of all blocks: boundary masks ({0x0000, 0x0007, 0xfff8, 0xffff}, 4 values), top-4-bits-only values (k·4096 for k = 1–15, 15 values), and single low bits (2^i for i = 0–11, 12 values). The remaining 65,505 values are always shown as 'Other' so every versioned block is accounted for.",
    "What produces each class — ASIC models, firmware, proxy software, or pool stratum configuration — is untested. This visual shows observed header version-bit patterns per pool per 2,016-block difficulty epoch only; it does not attribute hardware, firmware, or ownership.",
    "Pool labels come from each block's coinbase identification (inferred from payout addresses and tags); unidentified blocks and any blocks missing a stored header version are counted explicitly. Clicking a pool row tracks that pool across epochs below, showing empty gaps for epochs in which that pool mined no blocks.",
  ],
});
