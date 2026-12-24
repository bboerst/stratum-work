/**
 * A block's template-provider credit in words (lib/blockProviders.ts), for the Block page and the Forks page: the text
 * and its hover. Client-safe.
 */
import type { BlockBuilderState, CreditProvider } from './blockProviders';

export type CreditTextInput = {
  state: BlockBuilderState;
  feeds: readonly string[];
  providers: readonly CreditProvider[];
  epoch: number | null;
};

/** The template provider credited with the block, from its own transaction set (lib/blockProviders.ts). */
export function creditText(c: CreditTextInput | null | undefined): { text: string; title: string } | null {
  if (!c) return null;
  switch (c.state) {
    case "provider":
    case "several":
      return {
        text: c.providers.map(p => p.name).join(" / "),
        title: `Template provider${c.providers.length > 1 ? "s" : ""} of the matched templates' (feed, pool paid) nodes (${c.feeds.join(", ")}), as grouped in epoch ${c.epoch}. Inferred from the transaction set, not from the block's pool.`,
      };
    case "matched": return { text: "no provider", title: `Matched by ${c.feeds.join(", ")}, but no matched (feed, pool paid) node has a template provider in epoch ${c.epoch}.` };
    case "not_matched": return { text: "not matched", title: "No stored template carried this block's transactions, though a feed's templates pay its pool." };
    case "not_collected": return { text: "pool not collected", title: "No stored template carried this block's transactions, and none of our feeds' templates pay its pool." };
    case "empty": return { text: "empty block", title: "The block has no transactions besides its coinbase: every empty template matches it, proving nothing." };
    case "header_only": return { text: "header only", title: "Full block unavailable (header only): transactions aren't stored, so no template match can be checked." };
    case "pending": return { text: "matching…", title: "The block's merkle path isn't stored yet." };
  }
}
