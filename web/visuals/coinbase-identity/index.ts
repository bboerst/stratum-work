import { defineVisual } from "../framework/types";
import meta from "./meta";
import CoinbaseIdentity from "./CoinbaseIdentity";
import { coinbaseIdentitySettings } from "./settings";

export default defineVisual({
  ...meta,
  settings: coinbaseIdentitySettings,
  component: CoinbaseIdentity,
  about: [
    "Shows which pool identity each feed's coinbase tag claims across a shared UTC receive-time axis. Receive time is used instead of block height because templates from other chains carry unrelated heights, and comparing simultaneous switches across feeds requires one clock.",
    "Every collector connection is read separately from raw templates across all chains (not deduplicated to one stream per pool), so an identity switch on a single connection is visible rather than hidden. When a feed's connections disagree within a bucket, the strip splits proportionally by connection share. Click any feed row to inspect its individual connections and run-length segments.",
    "Raw coinbase strings vary per job (counters, region suffixes, stray bytes), so the server parses each coinbase with the shared parser (after redacting any configured account strings) and matches the scriptSig tag against the public pool tag list (literal tags first, then regexes). Unmatched tags appear in neutral slate with their sanitized plain-text tag on hover; unparseable coinbases are counted explicitly rather than dropped.",
    "A coinbase tag is only what a pool writes in its scriptSig (inferred, not proof of who chose the transactions or operates the feed). Hourly sampling reads the first and last template per connection and hour so long windows stay bounded on compressed history; very brief mid-hour switches that revert within the same hour may not appear.",
  ],
});
