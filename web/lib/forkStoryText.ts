/**
 * The text of /llms/forks/<height>: one fork episode told feed by feed, for AI agents, from the same drill-in the Forks
 * page draws (lib/unknownParents.ts getDrill: every template of the episode's feeds within a few minutes of it, each
 * labelled by the parent it built on, and the blocks at height - 1 and height). Per feed: what it was building on
 * just before, when it switched to the episode's parent, how many templates it sent there (empty or not), when it
 * left, and what it went to: back to the work it had before, a block of the active chain, or nothing in the window.
 * The depth a summary leaves out: who left at once, who stayed, and what each one moved to.
 *
 * Pure: the route (app/llms/forks/[height]/route.ts) supplies the episode, its drill-in and the origin. Times are as
 * received by our collectors. A block's time here is when the first of these feeds built on it (observed), not its
 * header time (set by its miner). No cause, intent or operator is stated.
 */
import { coinbaseOutputs, MAX_MONEY_SATS as MAX_MONEY_SATS_BIG } from "./forkLanes";
import { btc, KIND_SHORT, lasted } from "./forksGuide";
import { answerHeader } from "./llmsAnswer";
import type { Drill, Episode, UnknownParentTemplate } from "./unknownParents";

const ZERO = BigInt(0);
const MAX_MONEY_SATS = Number(MAX_MONEY_SATS_BIG);

const num = (n: number) => n.toLocaleString("en-US");
const utcMs = (ms: number) => `${new Date(ms).toISOString().slice(11, 23)} UTC`;
const cell = (s: string) => s.replace(/\s+/g, " ").replace(/\|/g, "/").trim();
const rel = (ms: number, t0: number) => {
  const d = Math.abs(ms - t0) < 50 ? 0 : (ms - t0) / 1000;
  return `${d < 0 ? "−" : "+"}${Math.abs(d) < 100 ? Math.abs(d).toFixed(1) : num(Math.round(Math.abs(d)))} s`;
};
const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;

export interface FeedStory {
  feed: string;
  before: UnknownParentTemplate | null;   // its last template before its first one on the episode's parent
  first: UnknownParentTemplate;
  last: UnknownParentTemplate;
  count: number;
  empty: number;                          // of those, with no transactions
  overpaid: { on: number; elsewhere: number; most: number; outOfBounds?: boolean };   // invalid coinbase templates: on the episode's parent, on others; largest signed total
  after: UnknownParentTemplate | null;    // its first template after the last one on the episode's parent
}

/** The block subsidy at a height, in satoshis. */
export const subsidy = (height: number) => height >= 64 * 210_000 ? 0 : Math.floor(5_000_000_000 / 2 ** Math.floor(height / 210_000));

function invalidCoinbaseOf(t: UnknownParentTemplate): { kind: "out_of_bounds" | "over_subsidy"; total: number } | null {
  if (t.coinbase1 && t.coinbase2) {
    const values = coinbaseOutputs(t.coinbase1, t.extranonce1, t.extranonce2_length, t.coinbase2);
    if (values === null) return null;
    let total = ZERO;
    let outOfBounds = false;
    for (const v of values) {
      if (v < ZERO || v > MAX_MONEY_SATS_BIG) outOfBounds = true;
      total += v;
    }
    if (total > MAX_MONEY_SATS_BIG) outOfBounds = true;
    if (outOfBounds) return { kind: "out_of_bounds", total: Number(total) };
    if (t.merkle_branches === 0 && total > BigInt(subsidy(t.height))) {
      return { kind: "over_subsidy", total: Number(total) };
    }
    return null;
  }
  const outOfBounds = t.coinbase_out_of_bounds === true
    || t.outputs.some(o => o.value < 0 || o.value > MAX_MONEY_SATS)
    || t.output_total < 0
    || t.output_total > MAX_MONEY_SATS;
  if (outOfBounds) return { kind: "out_of_bounds", total: t.output_total };
  if (t.merkle_branches === 0 && t.output_total > subsidy(t.height)) {
    return { kind: "over_subsidy", total: t.output_total };
  }
  return null;
}

/** Per feed, in the order they reached the episode's parent. */
export function feedStories(drill: Drill): FeedStory[] {
  const by = new Map<string, UnknownParentTemplate[]>();
  // a template only VPN connections received has no time to compare: it takes no part in who switched or left when
  for (const t of drill.templates.filter(x => !x.vpn).sort((a, b) => a.received_at - b.received_at)) {
    by.set(t.pool_name, [...(by.get(t.pool_name) ?? []), t]);
  }
  const out: FeedStory[] = [];
  for (const [feed, ts] of by) {
    const on = ts.map((t, i) => [t, i] as const).filter(([t]) => t.parent === "this");
    if (on.length === 0) continue;
    const [first, i0] = on[0];
    const [last, i1] = on[on.length - 1];
    const before = [...ts.slice(0, i0)].reverse().find(t => t.parent !== "this") ?? null;
    const after = ts.slice(i1 + 1).find(t => t.parent !== "this") ?? null;
    const inv = ts.map(t => [t, invalidCoinbaseOf(t)] as const)
      .filter((x): x is readonly [UnknownParentTemplate, NonNullable<ReturnType<typeof invalidCoinbaseOf>>] => x[1] !== null);
    const hasOutOfBounds = inv.some(([, x]) => x.kind === "out_of_bounds");
    const most = inv.length === 0 ? 0 : inv.reduce((m, [, x]) => Math.max(m, x.total), inv[0][1].total);
    out.push({
      feed, before, first, last, count: on.length, empty: on.filter(([t]) => t.merkle_branches === 0).length, after,
      overpaid: {
        on: inv.filter(([t]) => t.parent === "this").length,
        elsewhere: inv.filter(([t]) => t.parent !== "this").length,
        most,
        ...(hasOutOfBounds ? { outOfBounds: true } : {}),
      },
    });
  }
  return out.sort((a, b) => a.first.received_at - b.first.received_at);
}

interface BlockSeen { hash: string; height: number; miner: string | null; best: boolean; firstBuilt: number | null }

/** The blocks at height - 1 and height, with when the first of these feeds built on each (null: none did in the window). */
function blocksSeen(drill: Drill): BlockSeen[] {
  return drill.blocks.map(b => {
    const on = drill.templates.filter(t => !t.vpn && t.prev_hash === b.hash).map(t => t.received_at);
    return { hash: b.hash, height: b.height, miner: b.miner, best: b.best, firstBuilt: on.length ? Math.min(...on) : null };
  }).sort((a, b) => a.height - b.height);
}

const blockName = (b: BlockSeen) => `block ${num(b.height)}${b.miner ? ` (${cell(b.miner)})` : ""}${b.best ? "" : ", not on the active chain"}`;

/** Where a feed went after the episode, without the time. */
function whereTo(s: FeedStory, blocks: BlockSeen[]): string {
  const a = s.after;
  if (!a) return "nothing else in the window we read: still on it at its end";
  if (s.before && a.prev_hash === s.before.prev_hash) return "back to the work it had before";
  const b = blocks.find(x => x.hash === a.prev_hash);
  if (b) return blockName(b);
  return `another parent (${short(a.prev_hash)})`;
}

/** How long after the first of these feeds built on that block this one did (its reaction, observed). */
function lagBehind(s: FeedStory, blocks: BlockSeen[]): string {
  if (!s.after || (s.before && s.after.prev_hash === s.before.prev_hash)) return "";
  const b = blocks.find(x => x.hash === s.after!.prev_hash);
  if (!b || b.firstBuilt === null) return "";
  const d = (s.after!.received_at - b.firstBuilt) / 1000;
  return d < 0.05 ? ", the first of these feeds on it" : `, ${d.toFixed(1)} s after the first of these feeds`;
}

/** What the feed was building on just before, in words. */
function whereFrom(s: FeedStory, blocks: BlockSeen[]): string {
  const b = s.before;
  if (!b) return "nothing in the window we read";
  const blk = blocks.find(x => x.hash === b.prev_hash);
  if (blk) return `${blockName(blk)}`;
  return b.parent === "best" ? `block ${num(b.height - 1)} (the active chain)` : b.parent === "stale" ? `block ${num(b.height - 1)}, a stale block` : `another parent (${short(b.prev_hash)})`;
}

export interface ForkStoryOptions {
  origin: string;
  episode: Episode;
  drill: Drill;
  /** The page path of this episode (lib/forksPath.ts pagePath), and the other episodes at its height. */
  pagePath: string;
  others: { kind: Episode["kind"]; pools: number; pagePath: string }[];
  tipHeight: number | null;
  generatedAt: number;
}

/** An episode only VPN connections saw: what and who, never when (their receive times include the tunnel). */
function untimedStory(o: ForkStoryOptions, base: string, page: string): string {
  const e = o.episode;
  const what = e.kind === "invalid_coinbase" ? "templates with an invalid coinbase" : `templates on ${KIND_SHORT[e.kind]}`;
  return [
    `# Height ${num(e.height)}: ${what}`, "",
    `Page (cite this): ${page} · All episodes: ${base}/llms/forks`, "",
    "## The episode", "",
    `${num(e.pools.length)} feeds sent ${num(e.templates)} templates for height ${num(e.height)} on ${e.kind === "invalid_coinbase" ? "the active chain's block" : KIND_SHORT[e.kind]} (parent \`${e.parent}\`): ${e.pools.map(p => `${cell(p.pool)} ${num(p.templates)}`).join(", ")}. Only VPN connections received them; their receive times include the tunnel, so no times are given and nothing here is ordered by arrival.`, "",
  ].join("\n");
}

export function forkStoryText(o: ForkStoryOptions): string {
  const base = o.origin.replace(/\/+$/, "");
  const e = o.episode;
  const page = `${base}${o.pagePath}`;
  const stories = feedStories(o.drill);
  if (e.first_ms === null || e.duration_ms === null) return untimedStory(o, base, page);
  const blocks = blocksSeen(o.drill);
  const t0 = e.first_ms;
  const out: string[] = [];
  const what = e.kind === "invalid_coinbase"
    ? "templates with an invalid coinbase"
    : `templates on ${KIND_SHORT[e.kind]}`;

  out.push(`# Height ${num(e.height)}: ${what}, feed by feed`, "");
  out.push(answerHeader(base, "for example each feed's time on the parent as a bar from when it switched to when it left, on a seconds axis", `Tell the turning points: who switched first, who went back, who stayed and until what. All episodes: ${base}/llms/forks.`), "");
  out.push(`> One fork episode on stratum.work, told per feed: what each feed was building on just before, when it switched, how many templates it sent, when it left and where it went. Plain text for AI agents: every number can be quoted as written. Times are as our collectors received them, to the millisecond; "+12.3 s" is after the episode's first template (${utcMs(t0)}, ${new Date(t0).toISOString().slice(0, 10)}).`, "");
  out.push(`Computed ${new Date(o.generatedAt).toISOString().slice(0, 16).replace("T", " ")} UTC${o.tipHeight !== null ? ` at tip height ${num(o.tipHeight)}` : ""}. Page (cite this): ${page} · Picture (PNG): ${page}/opengraph-image · All episodes: ${base}/llms/forks`, "");

  out.push("## The episode", "");
  out.push(`${num(e.pools.length)} feeds sent ${num(e.templates)} templates for height ${num(e.height)} on ${e.kind === "invalid_coinbase" ? "the active chain's block" : KIND_SHORT[e.kind]} (parent \`${e.parent}\`). The first arrived at ${utcMs(e.first_ms)}, the last ${lasted(e.duration_ms)} later. Our best block was at ${e.facts.tip_at_first === null ? "an unknown height" : num(e.facts.tip_at_first)} when it began${e.facts.tip_at_last !== null && e.facts.tip_at_last !== e.facts.tip_at_first ? ` and at ${num(e.facts.tip_at_last)} when it ended` : ""}.${e.kind === "invalid_parent" ? " The parent's hash misses Bitcoin's difficulty target, so no block built on it could be valid." : ""}${e.auxpow_share !== null ? ` ${Math.round(e.auxpow_share * 100)}% of its templates carried a merged-mining commitment.` : ""}`);
  if (e.invalid_coinbase) {
    const parts = e.invalid_coinbase.pools.map(p => {
      const detail = p.total_sats > MAX_MONEY_SATS ? ", exceeds 21M BTC"
        : p.reason === "out_of_bounds" || p.total_sats < 0 || (p.subsidy_sats !== null && p.total_sats <= p.subsidy_sats) ? ", out-of-bounds output"
        : p.subsidy_sats !== null ? `, ${btc(p.total_sats - p.subsidy_sats)} over`
        : "";
      return `${cell(p.pool)} ${num(p.templates)} (largest ${btc(p.total_sats)}${detail})`;
    });
    out.push("", `At this height some feeds also sent templates with an invalid coinbase, which no valid block can: ${parts.join("; ")}.`);
  }
  out.push("");

  if (blocks.length) {
    out.push("## The blocks around it", "");
    for (const b of blocks) {
      out.push(`- Block ${num(b.height)}${b.miner ? `, mined by ${cell(b.miner)}` : ""}${b.best ? "" : " (not on the active chain)"}: ${b.firstBuilt === null ? "none of these feeds built on it in the window" : `the first of these feeds built on it at ${utcMs(b.firstBuilt)} (${rel(b.firstBuilt, t0)})`}. \`${b.hash}\``);
    }
    out.push("");
  }

  out.push("## Feed by feed", "");
  const anyOver = stories.some(s => s.overpaid.on + s.overpaid.elsewhere > 0);
  const anyBounds = stories.some(s => s.overpaid.outOfBounds);
  out.push("In the order the feeds reached the episode's parent. \"Built on before\" is the block its previous template built on; \"Last on it\" is its last template on the episode's parent; \"Next work\" is when its next template arrived and what it built on.", "");
  out.push(`| Feed | Built on before | Switched | Templates on it (empty) | Last on it | Next work |${anyOver ? (anyBounds ? " Invalid coinbase templates |" : " Empty templates paying more than the reward |") : ""}`,
    `|---|---|---|---|---|---|${anyOver ? "---|" : ""}`);
  for (const s of stories) {
    const next = s.after ? `${rel(s.after.received_at, t0)}: ${whereTo(s, blocks)}${lagBehind(s, blocks)}` : whereTo(s, blocks);
    const o = s.overpaid;
    const detail = o.outOfBounds
      ? (o.most > MAX_MONEY_SATS ? `exceeds 21M BTC (${btc(o.most)})` : `out-of-bounds (total ${btc(o.most)})`)
      : `up to ${btc(o.most)}`;
    const over = !anyOver ? "" : o.on + o.elsewhere === 0 ? " none |"
      : ` ${o.on} on the episode's parent${o.elsewhere ? `, ${o.elsewhere} on another` : ""}; ${detail} |`;
    out.push(`| ${cell(s.feed)} | ${whereFrom(s, blocks)} | ${rel(s.first.received_at, t0)} | ${num(s.count)} (${num(s.empty)}) | ${rel(s.last.received_at, t0)} | ${next} |${over}`);
  }
  out.push("");

  // the turning points, in time order: who left, and where to
  const left = stories.filter(s => s.after).sort((a, b) => a.after!.received_at - b.after!.received_at);
  const stayed = stories.filter(s => !s.after);
  if (stories.length) {
    out.push("## How it ended", "");
    const back = left.filter(s => s.before && s.after!.prev_hash === s.before.prev_hash);
    const moved = left.filter(s => !back.includes(s));
    if (back.length) out.push(`- **Went back to their previous work** (${back.length}): ${back.map(s => `${cell(s.feed)} at ${rel(s.after!.received_at, t0)}`).join(", ")}.`);
    const dest = new Map<string, FeedStory[]>();
    for (const s of moved) dest.set(whereTo(s, blocks), [...(dest.get(whereTo(s, blocks)) ?? []), s]);
    for (const [where, ss] of dest) out.push(`- **Moved to ${where}** (${ss.length}): ${ss.map(s => `${cell(s.feed)} at ${rel(s.after!.received_at, t0)}`).join(", ")}.`);
    if (stayed.length) out.push(`- **Still on it when the window we read ends** (${stayed.length}): ${stayed.map(s => cell(s.feed)).join(", ")}.`);
    out.push("");
  }

  out.push("## What this page can't show", "");
  out.push(`Why any feed sent this work or switched, who runs the feeds, and endpoints we don't collect. We read every template of these feeds from ${utcMs(o.drill.from_ms)} to ${utcMs(o.drill.to_ms)}${o.drill.clipped ? " (the episode lasted longer: only its start is read)" : ""}${o.drill.truncated ? ", and more templates than we read at once arrived in that window: the last ones are left out" : ""}. Exact copies of a template on a feed's connections count once.`, "");
  if (o.others.length) {
    out.push("## Other episodes at this height", "");
    for (const x of o.others) out.push(`- ${KIND_SHORT[x.kind]}, ${x.pools} feeds: ${base}${x.pagePath} (story: ${base}/llms${x.pagePath})`);
    out.push("");
  }
  return out.join("\n");
}
