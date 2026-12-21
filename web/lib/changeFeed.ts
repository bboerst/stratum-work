/**
 * "Latest changes", the slot in front of the chain on the redesign's Home (#478): for each new template, what differs
 * from the same feed's previous one (utils/templateChangeDetection.ts). Pure, unit-tested in
 * lib/__tests__/changeFeed.test.ts; docs/methodology.md, "Latest changes".
 *
 *   compared only   a template that wasn't compared (the feed's first, after a gap, from another connection, out of
 *                   order) adds nothing: its diff wouldn't be with its predecessor.
 *   noise left out  the per-job changes the timing chart doesn't draw either (HIDDEN_CHANGE_TYPES: ntime, scriptSig
 *                   nonces and clocks, the reward, ...), and a new session on our own connection (not the template).
 *                   A template whose only changes are those adds no row.
 *   labels          short and lowercase (tx = the merkle branches, the transaction set); the full name in the hover.
 */
import { HIDDEN_CHANGE_TYPES, TemplateChangeType as T, getChangeTypeDescription, type TemplateChangeResult } from "@/utils/templateChangeDetection";

/** The short label per change type; types sharing a label are shown once. Unlisted types: "coinbase". */
const SHORT: Partial<Record<T, string>> = {
  [T.MERKLE_BRANCHES]: "tx",
  [T.PREV_HASH]: "parent",
  [T.HEIGHT]: "height",
  [T.CLEAN_JOBS]: "clean",
  [T.VERSION]: "version",
  [T.NBITS]: "nbits",
  [T.EXTRANONCE2_LENGTH]: "en2",
  [T.TX_VERSION]: "txver",
  [T.TX_LOCKTIME]: "locktime",
  [T.INPUT_SEQUENCE]: "sequence",
  [T.WITNESS_NONCE]: "witness",
  [T.COINBASE_OUTPUTS]: "outputs",
  [T.AUXPOW_HASH]: "auxpow",
  [T.AUXPOW_MERKLE_SIZE]: "auxpow",
  [T.AUXPOW_NONCE]: "auxpow",
  [T.OP_RETURN_RSK]: "rsk",
  [T.OP_RETURN_COREDAO]: "coredao",
  [T.OP_RETURN_SYSCOIN]: "sys",
  [T.OP_RETURN_HATHOR]: "hathor",
  [T.OP_RETURN_EXSAT]: "exsat",
  [T.OP_RETURN_OMNI]: "omni",
  [T.OP_RETURN_RUNESTONE]: "runes",
  [T.OP_RETURN_STACKS]: "stacks",
  [T.OP_RETURN_BIP47]: "bip47",
  [T.OP_RETURN_EMPTY]: "op_return",
  [T.OP_RETURN_OTHER]: "op_return",
  [T.OTHER]: "coinbase",
};

/** Left out besides HIDDEN_CHANGE_TYPES: our connection's new session is not a change to the pool's work. */
const LEFT_OUT: ReadonlySet<T> = new Set([T.SESSION]);

/** The order labels are listed in: the transaction set first, then the block, then everything else. */
const ORDER = ["parent", "height", "tx", "clean", "version", "nbits"];
const rank = (s: string) => { const i = ORDER.indexOf(s); return i < 0 ? ORDER.length : i; };

export interface ChangeLabel { short: string; full: string }

/** A template's visible changes as labels (rules above); empty when nothing visible changed. */
export function changeLabels(types: readonly T[]): ChangeLabel[] {
  const by = new Map<string, string[]>();
  for (const t of types) {
    if (HIDDEN_CHANGE_TYPES.has(t) || LEFT_OUT.has(t)) continue;
    const s = SHORT[t] ?? "coinbase";
    const full = getChangeTypeDescription(t);
    const list = by.get(s);
    if (!list) by.set(s, [full]); else if (!list.includes(full)) list.push(full);
  }
  return [...by].sort((a, b) => rank(a[0]) - rank(b[0]) || (a[0] < b[0] ? -1 : 1)).map(([short, full]) => ({ short, full: full.join("; ") }));
}

export interface ChangeEvent {
  /** Unique per template (the buffer's key). */
  key: string;
  feed: string;
  /** Our receive time, ms. */
  at: number;
  labels: ChangeLabel[];
}

/** A row for the feed, or null: only compared templates with a visible change add one. */
export function changeEvent(key: string, feed: string, at: number, result: Pick<TemplateChangeResult, "status" | "changeTypes">): ChangeEvent | null {
  if (result.status !== "compared") return null;
  const labels = changeLabels(result.changeTypes);
  return labels.length ? { key, feed, at, labels } : null;
}

/** The newest `max` events, newest first (new ones added in front; one per key). */
export function pushEvents(list: readonly ChangeEvent[], add: readonly ChangeEvent[], max: number): ChangeEvent[] {
  if (!add.length) return list as ChangeEvent[];
  const seen = new Set(list.map(e => e.key));
  const fresh = add.filter(e => !seen.has(e.key));
  return [...fresh, ...list].sort((a, b) => b.at - a.at).slice(0, max);
}

/** "now", "3s", "2m": the age of a row. */
export function ageText(at: number, now: number): string {
  const s = Math.floor((now - at) / 1000);
  if (s < 1) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h`;
}
