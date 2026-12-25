// Deterministic, synthetic template data for the performance harness. Made-up pools and coinbases with a realistic
// shape (BIP34 height, a pushed clock on some pools, text tags, extranonce, witness commitment and merge-mining-style
// OP_RETURNs, merkle branches shared between pools), so every run of every branch sees the same work. Never real
// data: this repository is public.

import { createHash } from "node:crypto";

export interface FixtureOptions {
  pools: number;
  /** Heights of history to pre-fill (the app keeps 3). */
  heights: number;
  /** Templates per pool per height in the pre-fill. */
  templatesPerHeight: number;
  seed: number;
}

export const DEFAULT_FIXTURE: FixtureOptions = { pools: 30, heights: 3, templatesPerHeight: 12, seed: 42 };

export const BASE_HEIGHT = 900_000;
/** Canonical default pages measured by the perf harness (run.ts, merge.ts). */
export const DEFAULT_PAGES: readonly string[] = [
  "/",
  "/timing",
  "/sankey",
  "/v/pool-clocks",
  "/forks",
  "/providers",
  "/v",
  `/height/${BASE_HEIGHT}`,
];
/** Seconds between blocks in the fixture (the pre-fill spreads each height's templates over one interval). */
export const BLOCK_SECONDS = 600;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const hexOf = (n: number, bytes: number) => {
  let out = "";
  for (let i = 0; i < bytes; i++) out += ((n >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
  return out;
};
const ascii = (s: string) => Buffer.from(s, "ascii").toString("hex");
const push = (hex: string) => (hex.length / 2).toString(16).padStart(2, "0") + hex;
const randHex = (r: () => number, bytes: number) => {
  let s = "";
  for (let i = 0; i < bytes; i++) s += Math.floor(r() * 256).toString(16).padStart(2, "0");
  return s;
};

export interface Template {
  pool_name: string;
  timestamp: string; // hex nanoseconds
  job_id: string;
  height: number;
  prev_hash: string;
  version: string;
  coinbase1: string;
  coinbase2: string;
  extranonce1: string;
  extranonce2_length: number;
  clean_jobs: boolean;
  merkle_branches: string[];
  nbits: string;
  ntime: string;
  lat_ms: number;
  lat_m: string;
  conns?: string[];
  vpn?: boolean;
}

export class Fixture {
  readonly opts: FixtureOptions;
  readonly pools: { name: string; clock: number | null; tag: string; en1: string; mm: boolean }[];
  private r: () => number;
  private branchPool: string[];
  private seq = 0;
  /** Anchored to the run's start, so time windows (e.g. the timing chart's) contain the data: the tip block was
   * mined 5 minutes before it. */
  readonly tipTimeS: number;

  constructor(opts: Partial<FixtureOptions> = {}, startS = Date.now() / 1000) {
    this.tipTimeS = Math.floor(startS) - 300;
    this.opts = { ...DEFAULT_FIXTURE, ...opts };
    this.r = rng(this.opts.seed);
    this.pools = Array.from({ length: this.opts.pools }, (_, i) => ({
      name: `Pool ${String(i + 1).padStart(2, "0")}`,
      clock: i % 3 === 0 ? [0, 20, -47, 2][i % 4] : null, // a third push a clock, with a per-pool offset
      tag: `/Synthetic Pool ${i + 1}/`,
      en1: randHex(this.r, 4),
      mm: i % 2 === 0,
    }));
    this.branchPool = Array.from({ length: 64 }, () => randHex(this.r, 32));
  }

  /** Each pool's payout script (P2WPKH), the same in every template, as a real pool's is. */
  payoutScript(poolIndex: number): string {
    return "0014" + hexOf(poolIndex + 1, 4).repeat(5);
  }

  prevHash(height: number): string {
    return hexOf(height, 4).padEnd(64, "0");
  }

  /** One template of `pool` at `height`, received at `timeS` (Unix seconds, fractional). */
  template(poolIndex: number, height: number, timeS: number): Template {
    const p = this.pools[poolIndex];
    const r = this.r;
    const ntime = Math.floor(timeS);
    const sigBefore =
      push(hexOf(height, 3)) +
      (p.clock !== null ? push(hexOf(ntime + p.clock, 4)) : "") +
      push(ascii(p.tag)) +
      (p.mm ? push("fabe6d6d" + randHex(r, 32) + hexOf(8, 4) + hexOf(0, 4)) : "");
    const en2Len = 8;
    const sigLen = sigBefore.length / 2 + p.en1.length / 2 + en2Len + 4;
    const coinbase1 = hexOf(2, 4) + "01" + "00".repeat(32) + "ffffffff" + sigLen.toString(16).padStart(2, "0") + sigBefore;
    randHex(r, 20); // the per-template payout before #344: drawn still, so the rest of the fixture is unchanged
    const outputs: string[] = [
      hexOf(312_500_000, 4) + "00000000" + push(this.payoutScript(poolIndex)),
      "0000000000000000" + push("6a24aa21a9ed" + randHex(r, 32)),
    ];
    if (p.mm) outputs.push("0000000000000000" + push("6a" + push(ascii("RSKBLOCK:") + randHex(r, 32))));
    const coinbase2 = randHex(r, 4) + "ffffffff" + outputs.length.toString(16).padStart(2, "0") + outputs.join("") + "00000000";
    // 10-13 branches, mostly shared between pools at the same height (as real templates are)
    const branches = Array.from({ length: 10 + Math.floor(r() * 4) }, (_, k) =>
      this.branchPool[(height * 7 + k * 3 + (r() < 0.2 ? Math.floor(r() * 64) : 0)) % this.branchPool.length]
    );
    return {
      pool_name: p.name,
      timestamp: (BigInt(Math.round(timeS * 1e6)) * BigInt(1000)).toString(16),
      job_id: (++this.seq).toString(16),
      height,
      prev_hash: this.prevHash(height - 1),
      version: "20000000",
      coinbase1,
      coinbase2,
      extranonce1: p.en1,
      extranonce2_length: en2Len,
      clean_jobs: false,
      merkle_branches: branches,
      nbits: "17023a04",
      ntime: ntime.toString(16),
      lat_ms: 20 + Math.round(r() * 120),
      lat_m: "tcp",
    };
  }

  /** History rows already generated, so repeated pre-fill reads return identical templates. */
  private readonly history = new Map<string, Template>();

  /** The /api/realtime-prefill response: `heights` heights ending at the tip + 1, spread over 10-minute blocks. */
  prefill(nowS: number) {
    const tip = this.tipAt(nowS);
    const templates: Template[] = [];
    for (let h = tip - this.opts.heights + 2; h <= tip + 1; h++) {
      const start = this.blockTime(h - 1);
      for (let i = 0; i < this.opts.pools; i++) {
        for (let k = 0; k < this.opts.templatesPerHeight; k++) {
          const t = start + (k / this.opts.templatesPerHeight) * BLOCK_SECONDS + i * 0.05;
          if (t > nowS) continue;
          // The same row every time, as a database returns it (template() draws fresh random bytes on each call).
          const key = `${i}|${h}|${t}`;
          let row = this.history.get(key);
          if (!row) this.history.set(key, (row = this.template(i, h, t)));
          templates.push(row);
        }
      }
    }
    return {
      enabled: true,
      tip: { height: tip, timestamp: this.blockTime(tip) },
      heights: Array.from({ length: this.opts.heights }, (_, k) => tip + 1 - k),
      templates,
    };
  }

  /** When block `h` was mined: the tip at tipTimeS, earlier ones every BLOCK_SECONDS, later ones on the same grid. */
  blockTime(h: number) {
    return this.tipTimeS + (h - BASE_HEIGHT) * BLOCK_SECONDS;
  }

  tipAt(nowS: number) {
    return BASE_HEIGHT + Math.floor((nowS - this.tipTimeS) / BLOCK_SECONDS);
  }

  /**
   * /api/forks: 36 synthetic episodes over 90 days (a little over the default 6 epochs), a mix of the kinds (block
   * races across many pools on recorded and unrecorded stale blocks, short bursts of another chain on one pool, invalid
   * parents), some with an invalid-coinbase badge. Its own random stream, so the other fixtures don't change.
   */
  unknownParents(nowS: number) {
    const r = rng(this.opts.seed + 7);
    const end = nowS * 1000, start = end - 90 * 86_400_000;
    const tip = this.tipAt(nowS);
    const episodes = Array.from({ length: 36 }, (_, i) => {
      const kind = i % 6 === 5 ? "invalid_parent" : i % 6 === 1 ? "stale" : i % 6 === 4 ? "bitcoin_block" : "other_chain";
      const first = Math.floor(start + ((i + r()) / 36) * (end - start));
      const duration = Math.floor((kind === "other_chain" ? 10 + r() * 170 : 30 + r() * 600) * 1000);
      const n = kind === "other_chain" ? 1 : 1 + Math.floor(r() * 12);
      const pools = Array.from({ length: n }, (_, k) => ({
        pool: this.pools[kind === "other_chain" ? 0 : (k * 7 + i) % this.opts.pools].name,
        connections: k % 3 === 0 ? ["a"] : ["a", "b"], templates: 1 + Math.floor(r() * 40),
      }));
      const height = kind === "other_chain" ? 6_000_000 + i * 3 : tip - 13_000 + i * 320;
      const offset = kind === "other_chain" ? height - 1 - (tip - 13_000 + i * 320) : 0;
      return {
        parent: (kind === "invalid_parent" ? "ff".repeat(28) : "00".repeat(9) + randHex(r, 19)) + hexOf(i, 4),
        height, heights: [height], pools, first_ms: first, last_ms: first + duration, duration_ms: duration,
        templates: pools.reduce((s, p) => s + p.templates, 0), auxpow_templates: 0, auxpow_share: 0,
        facts: {
          tip_at_first: height - 1 - offset, tip_at_last: height - 1 - offset, tip_offset: offset,
          nbits: [kind === "other_chain" ? "1a0abcde" : "17030ecd"],
          bitcoin_bits: kind === "other_chain" ? null : "17030ecd", bitcoin_bits_at: null,
          bitcoin_difficulty: kind === "other_chain" ? null : true, pow_ok: kind !== "invalid_parent",
          pow_bits: kind === "other_chain" ? "1a0abcde" : "17030ecd", in_stale_blocks: kind === "stale",
          stale_block: kind === "stale" ? { height: height - 1, header_source: "node", miner: pools[0].pool } : null,
        },
        kind,
        invalid_coinbase: kind === "stale" && i % 4 === 1 ? { height, pools: pools.slice(0, 2).map((p) => ({
          pool: p.pool, templates: 2, total_sats: 328_466_550, subsidy_sats: 312_500_000 })) } : null,
      };
    });
    return {
      enabled: true, supported: true, range: "6e", blocks: 12_096, tip_height: tip, from_height: tip - 12_096,
      generated_at: end, episodes,
    };
  }

  /**
   * /api/forks?view=strip: 90 races and invalid rows over 65 epochs (all history), as the page's strip reads them.
   */
  forksStrip(nowS: number) {
    const r = rng(this.opts.seed + 11);
    const tip = this.tipAt(nowS), from = tip - 65 * 2016;
    const rows = Array.from({ length: 90 }, (_, i) => {
      const pos = from + Math.floor(((i + r()) / 90) * (tip - from));
      const kind = i % 23 === 7 ? "invalid_parent" : i % 19 === 3 ? "bitcoin_block" : "stale";
      return [pos, pos, kind, i % 9 === 4 ? 1 : 0, "00".repeat(28) + hexOf(i, 4)];
    });
    for (const e of this.unknownParents(nowS).episodes) {
      if (e.kind !== "other_chain") rows.push([e.facts.tip_at_first + 1, e.height, e.kind, e.invalid_coinbase ? 1 : 0, e.parent]);
    }
    return { enabled: true, supported: true, tip_height: tip, from_height: from, generated_at: nowS * 1000,
      other_chain_epochs: [Math.floor((tip - 3000) / 2016)], rows };
  }

  /**
   * /api/template-providers[?range=…]: blocks by template provider over 65 epochs (all history) and the current one so
   * far, as the Template providers page reads them: 14 providers (8 with a colour), some serving several feeds or
   * paying several pools, miner-built blocks, and blocks on no feed of ours.
   */
  templateProviders(nowS: number, range: string) {
    const r = rng(this.opts.seed + 13);
    const palette = ["#f59e0b", "#3b82f6", "#8b5cf6", "#ef4444", "#10b981", "#06b6d4", "#f472b6", "#84cc16"];
    const tip = this.tipAt(nowS), current = Math.floor(tip / 2016);
    const fmt = (h: number) => h.toLocaleString("en-US");
    const name = (k: number) => this.pools[k % this.opts.pools].name;
    // gap: the second pool's templates weren't collected that epoch (its blocks are "not on our feeds", drawn outlined)
    const column = (label: string, title: string, tot: number, gap = false) => {
      const weights = Array.from({ length: 14 }, (_, k) => (0.8 + 0.4 * r()) / (k + 1.5));
      const sum = weights.reduce((a, b) => a + b, 0);
      const groups = weights.map((w, k) => {
        const payers = k % 5 === 0 ? [name(k), name(14 + k)] : [name(k)];
        const feeds = k % 3 === 1 ? [...payers, name(20 + k)] : payers;
        const n = Math.floor((tot * 0.94 * w) / sum);
        const proven_n = Math.floor(n * 0.72);
        return {
          name: name(k) + (payers.length > 1 ? ` +${payers.length - 1}` : ""), n,
          colour: palette[k] ?? "#5d5c57", hatched: payers.length > 1, pools: payers, payers, feeds, kind: "producer",
          creators: [], via: [], op: k, proven_n,
        };
      });
      const missed = gap ? groups.splice(1, 1)[0].n : 0;
      groups.sort((a, b) => b.n - a.n);
      groups.forEach((g, idx) => { g.op = idx; });
      const proven = groups.reduce((s, g) => s + g.proven_n, 0);
      const prodTotal = groups.reduce((s, g) => s + g.n, 0);
      const tiebreak = Math.floor((prodTotal - proven) * 0.35);
      const by_name = prodTotal - proven - tiebreak;
      const miner = Math.floor(tot * 0.03);
      const rest = tot - miner - prodTotal;
      const via: [string, number][] = missed ? [[name(1), missed], [name(29), rest - missed]] : [[name(29), rest]];
      return { label, title, tot, proven, tiebreak, by_name, partial_pairs: groups.length >= 3 ? [[1, 2]] : [], groups: [
        ...groups,
        { name: "Miner-built", n: miner, colour: "#facc15", hatched: false, pools: ["Miner-built templates"], payers: [], feeds: [], kind: "miner",
          creators: Array.from({ length: 12 }, (_, i) => [`Miner ${i + 1}`, 12 - i]), via: [[name(9), miner]] },
        { name: "not on our feeds", n: rest, colour: "#2a2a28", hatched: false, pools: ["not on our feeds"], payers: [], feeds: [], kind: "other", creators: [], via },
      ] };
    };
    const day = (h: number) => new Date((nowS - (tip - h) * BLOCK_SECONDS) * 1000).toISOString().slice(0, 10);
    const epochs = Array.from({ length: 66 }, (_, i) => {
      const lo = (current - 65 + i) * 2016, hi = lo + 2015, last = Math.min(hi, tip);
      return column(fmt(lo), `blocks ${fmt(lo)}–${fmt(hi)}${last < hi ? ` (to ${fmt(last)} so far)` : ""}, ${day(lo)} to ${day(last)}`, last - lo + 1, i < 8);
    });
    const keep = range === "6e" ? 6 : range === "26e" ? 26 : epochs.length;
    const defaultPie = epochs[epochs.length - 2];
    const firstHeight = (current - 65) * 2016;
    const pieRanges: readonly { blocks: number | null; label: string }[] = [
      { blocks: 144, label: "144 blocks" }, { blocks: 2016, label: "2,016 blocks" },
      { blocks: 12096, label: "12,096 blocks" }, { blocks: 52416, label: "52,416 blocks" }, { blocks: null, label: "All" },
    ];
    return {
      columns: epochs.slice(-keep),
      pies: pieRanges.map(({ blocks: n, label }) => ({
        label,
        from_height: n === null ? firstHeight : Math.max(firstHeight, tip - n + 1),
        to_height: tip,
        tot: defaultPie.tot,
        groups: defaultPie.groups,
      })),
      legend: [...palette.map((colour, k) => ({ name: name(k), colour })), { name: "miner-built templates", colour: "#facc15" }, { name: "others", colour: "#5d5c57" }],
      tip_height: tip, from_height: firstHeight, heights_counted: tip - firstHeight, range, generated_at: nowS * 1000,
    };
  }

  /**
   * /api/forks/timeline?height=…: one race's runs, as the server sends them: about 30 pools, most on the block that
   * stayed, a few on the stale one, some switching, one with a run of invalid work.
   */
  forkLanes(nowS: number, height: number) {
    const r = rng(this.opts.seed + height);
    const active = this.prevHash(height - 1), stale = "00".repeat(9) + randHex(r, 19) + "0000";
    const fromMs = this.blockTime(height - 1) * 1000;
    const blockMs = this.blockTime(height) * 1000;
    const spanMs = Math.max(80_000, blockMs - fromMs);
    const lanes = Array.from({ length: Math.min(30, this.opts.pools) }, (_, k) => {
      const start = Math.floor(r() * 3000), onStale = k % 5 === 0, emptyFirst = k % 2 === 0;
      const runs: [number, number, 0 | 1, 0 | 1][] = [[start, onStale ? 1 : 0, 0, emptyFirst ? 1 : 0]];
      if (emptyFirst) runs.push([start + 350 + Math.floor(r() * 600), onStale ? 1 : 0, 0, 0]);
      if (k % 7 === 3) runs.push([start + 1500, onStale ? 1 : 0, 1, 1], [start + 20_000, onStale ? 1 : 0, 0, 0]);
      if (onStale && k % 10 === 0) runs.push([start + 40_000 + Math.floor(r() * 20_000), 0, 0, 0]);
      return { pool: this.pools[k].name, runs, end: spanMs + Math.floor(r() * 2000) };
    });
    return {
      height, active, from_ms: fromMs, last_ms: spanMs,
      parents: [{ hash: active, status: "canonical", kind: null }, { hash: stale, status: "stale", kind: null }],
      lanes,
      blocks: [
        { hash: active, height: height - 1, seen_ms: fromMs - 150, best: true, miner: this.pools[1].name, stale_only: false, work_ms: null },
        { hash: stale, height: height - 1, seen_ms: null, best: false, miner: this.pools[5 % this.opts.pools].name, stale_only: true, work_ms: fromMs + 120 },
        { hash: this.prevHash(height), height, seen_ms: blockMs, best: true, miner: this.pools[0].name, stale_only: false, work_ms: null },
      ],
    };
  }

  /** /api/forks?parent=…: the episode's pools, a template every 5 s each over its minutes ± 5 (thousands). */
  unknownParentDrill(nowS: number, parent: string) {
    const summary = this.unknownParents(nowS);
    const episode = summary.episodes.find((e) => e.parent === parent);
    if (!episode) return { error: "no such episode" };
    const from_ms = episode.first_ms - 300_000, to_ms = episode.last_ms + 300_000;
    const labels = ["best", "this", "best"] as const;
    const templates = [];
    for (const [pi, p] of episode.pools.entries()) {
      for (let t = from_ms + pi * 300; t <= to_ms; t += 5000) {
        const phase = t < episode.first_ms ? 0 : t <= episode.last_ms ? 1 : 2;
        templates.push({
          id: `${pi}-${t}`, pool_name: p.pool, parent: labels[phase], connections: p.connections,
          height: episode.height - 1 + phase, received_at: t, copies: p.connections.length, prev_hash: parent,
          version: "20000000", nbits: "17030ecd", ntime: Math.floor(t / 1000).toString(16), clean_jobs: true,
          extranonce1: "00000000", extranonce2_length: 4, merkle_branches: 12, coinbase_ok: true, scriptsig_height: episode.height,
          coinbase_tags: `/Synthetic Pool ${pi + 1}/`, auxpow: false, auxpow_root: null, auxpow_merkle_size: null,
          outputs: [{ value: 312_500_000, script_hex: "0014" + "11".repeat(20) }], output_total: 312_500_000,
        });
      }
    }
    templates.sort((a, b) => a.received_at - b.received_at);
    return {
      enabled: true, supported: true, episode, from_ms, to_ms, templates, truncated: false,
      blocks: [{ hash: this.prevHash(episode.height - 1), height: episode.height - 1, arrival_ms: episode.first_ms - 2000, best: true }],
    };
  }

  /**
   * /api/block-providers?from=…: the template provider of each block in a bucket of 16 heights (the redesign's blocks
   * strip, #441), a mix of the states: most blocks credited to one provider, some to several, some not matched.
   */
  blockProviders(nowS: number, from: number) {
    const tip = this.tipAt(nowS);
    const blocks = [];
    for (let h = Math.min(from + 15, tip); h >= from; h--) {
      const pool = this.pools[h % this.opts.pools].name;
      const k = h % 10;
      const provider = (i: number) => ({ name: this.pools[(h + i) % this.opts.pools].name, feeds: [this.pools[(h + i) % this.opts.pools].name] });
      const state = k < 6 ? "provider" : k === 6 ? "several" : k < 9 ? "not_matched" : "not_collected";
      const providers = state === "provider" ? [provider(0)] : state === "several" ? [provider(0), provider(1)] : [];
      blocks.push({ height: h, hash: this.prevHash(h), pool, state, feeds: providers.flatMap(p => p.feeds), providers, epoch: Math.floor(h / 2016) });
    }
    return { from, to: from + 15, blocks, generated_at: nowS * 1000 };
  }

  /**
   * /api/feed-shares: share of the last 2,016 blocks per feed (the redesign's live table, #446). Every third pool pays
   * the pool before it (a proxy pool), one pays no identified pool, and the shares fall off with the pool's index.
   */
  feedShares(nowS: number) {
    const tip = this.tipAt(nowS);
    const n = this.opts.pools;
    const blocksOf = (i: number) => Math.max(0, Math.round(400 / (i + 1)) - 3);
    const feeds = this.pools.map((p, i) => {
      const paid = i === n - 1 ? null : i % 3 === 2 ? i - 1 : i;
      return { feed: p.name, pool: paid === null ? null : this.pools[paid].name, blocks: paid === null ? null : blocksOf(paid), paid_fraction: 1 };
    });
    return { from_height: tip - 2015, to_height: tip, blocks: 2016, feeds, not_collected: 120, unidentified: 7, generated_at: nowS * 1000 };
  }

  /** /api/blocks?n=…[&height=…]: n blocks up to the tip, or centered around a requested past height. */
  blocks(nowS: number, n: number, aroundHeight?: number | null) {
    const tip = this.tipAt(nowS);
    const top = aroundHeight && aroundHeight > 0 ? Math.min(tip, aroundHeight + Math.floor(n / 2)) : tip;
    const blocks = Array.from({ length: n }, (_, k) => {
      const h = top - k;
      return {
        height: h,
        block_hash: this.prevHash(h),
        timestamp: this.blockTime(h),
        mining_pool: { name: this.pools[h % this.opts.pools].name },
        transactions: 3000,
        size: 1_500_000,
        weight: 3_990_000,
      };
    });
    return { blocks, has_more: true, next_height: top - n };
  }

  /**
   * Deterministic per-height templates for the Block page (/api/mining-notify, /api/block-template-matches,
   * /api/block-coinbase, /api/height-digest). Uses its own RNG stream so prefill() and the live stream never shift.
   */
  private heightBundle(height: number) {
    const r = rng(this.opts.seed + 19 + height);
    const prevBlockS = this.blockTime(height - 1);
    const blockS = this.blockTime(height);
    const zeroMs = prevBlockS * 1000 + 250;
    const blockMs = blockS * 1000;
    const spanS = Math.max(10, blockS - prevBlockS);
    const staleHash = "00".repeat(9) + randHex(r, 19) + "0000";
    const winBranches = Array.from({ length: 12 }, (_, k) => this.branchPool[(height * 11 + k * 5) % this.branchPool.length]);
    const makeRow = (
      poolIndex: number,
      timeS: number,
      seq: number,
      opts: { empty?: boolean; branches?: string[]; feeSats?: number; prevHash?: string; conns?: string[]; vpn?: boolean } = {},
    ): Template => {
      const p = this.pools[poolIndex];
      const ntime = Math.floor(timeS);
      const sigBefore =
        push(hexOf(height, 3)) +
        (p.clock !== null ? push(hexOf(ntime + p.clock, 4)) : "") +
        push(ascii(p.tag)) +
        (p.mm ? push("fabe6d6d" + randHex(r, 32) + hexOf(8, 4) + hexOf(0, 4)) : "");
      const en2Len = 8;
      const sigLen = sigBefore.length / 2 + p.en1.length / 2 + en2Len + 4;
      const coinbase1 = hexOf(2, 4) + "01" + "00".repeat(32) + "ffffffff" + sigLen.toString(16).padStart(2, "0") + sigBefore;
      const sats = 312_500_000 + (opts.feeSats ?? 1_500_000);
      const outputs: string[] = [
        hexOf(sats, 4) + "00000000" + push(this.payoutScript(poolIndex)),
        "0000000000000000" + push("6a24aa21a9ed" + randHex(r, 32)),
      ];
      if (p.mm) outputs.push("0000000000000000" + push("6a" + push(ascii("RSKBLOCK:") + randHex(r, 32))));
      const coinbase2 = randHex(r, 4) + "ffffffff" + outputs.length.toString(16).padStart(2, "0") + outputs.join("") + "00000000";
      const branches = opts.empty
        ? []
        : opts.branches ?? Array.from({ length: 10 + Math.floor(r() * 3) }, (_, k) =>
          this.branchPool[(height * 7 + k * 3 + (r() < 0.2 ? Math.floor(r() * 64) : 0)) % this.branchPool.length]);
      return {
        pool_name: p.name,
        timestamp: (BigInt(Math.round(timeS * 1e6)) * BigInt(1000)).toString(16),
        job_id: `h${height}-${seq.toString(16)}`,
        height,
        prev_hash: opts.prevHash ?? this.prevHash(height - 1),
        version: "20000000",
        coinbase1,
        coinbase2,
        extranonce1: p.en1,
        extranonce2_length: en2Len,
        clean_jobs: seq === 0,
        merkle_branches: branches,
        nbits: "17023a04",
        ntime: ntime.toString(16),
        lat_ms: 20 + Math.round(r() * 120),
        lat_m: "tcp",
        ...(opts.conns ? { conns: opts.conns } : {}),
        ...(opts.vpn ? { vpn: true } : {}),
      };
    };

    const rows: Template[] = [];
    const feedStats: {
      feed: string; firstMs: number | null; emptyMs: number | null; reliable: boolean;
      templates: number; sets: number; emptyTemplates: number; parents: number;
    }[] = [];
    let seq = 0;
    let winnerRow: Template | null = null;
    let secondMatchUs = 0;
    let firstMatchUs = 0;
    const matchLeadS = 14;
    const matchTimeS = blockS - matchLeadS;
    const staleFeeds: string[] = [];

    for (let i = 0; i < this.opts.pools; i++) {
      const vpnOnly = i === this.opts.pools - 1;
      const midHeight = i === this.opts.pools - 2;
      const emptyFirst = i % 2 === 0;
      const onStale = i > 0 && i <= 3;
      if (onStale) staleFeeds.push(this.pools[i].name);
      const firstOffsetMs = i === 0 ? 0 : Math.round(40 + i * 28 + r() * 90);
      const emptyDurMs = emptyFirst ? (i === 4 ? 18_000 : Math.round(250 + r() * 900)) : 0;
      let emptyCount = 0;
      const distinctSets = new Set<string>();

      for (let k = 0; k < this.opts.templatesPerHeight; k++) {
        let tS: number;
        if (k === 0) tS = (zeroMs + firstOffsetMs) / 1000;
        else if (k === 1 && emptyFirst) tS = (zeroMs + firstOffsetMs + emptyDurMs) / 1000;
        else if (k === this.opts.templatesPerHeight - 1 && (i === 0 || i === 1)) tS = matchTimeS + i * 0.12;
        else tS = prevBlockS + 1 + ((k / this.opts.templatesPerHeight) * (spanS - 20)) + i * 0.05;
        const isEmpty = k === 0 && emptyFirst;
        const isMatch = (i === 0 || i === 1) && k === this.opts.templatesPerHeight - 1;
        const prevHash = onStale && k === 0 ? staleHash : this.prevHash(height - 1);
        const row = makeRow(i, tS, seq++, {
          empty: isEmpty,
          branches: isMatch ? winBranches : undefined,
          feeSats: 1_200_000 + k * 80_000,
          prevHash,
          vpn: vpnOnly,
        });
        if (isEmpty) emptyCount++;
        else distinctSets.add(row.merkle_branches.join(","));
        if (i === 0 && isMatch) { winnerRow = row; firstMatchUs = Math.round(tS * 1e6); }
        if (i === 1 && isMatch) secondMatchUs = Math.round(tS * 1e6);
        rows.push(row);
      }

      feedStats.push({
        feed: this.pools[i].name,
        firstMs: vpnOnly ? null : firstOffsetMs,
        emptyMs: vpnOnly ? null : emptyDurMs,
        reliable: !vpnOnly && !midHeight,
        templates: this.opts.templatesPerHeight,
        sets: distinctSets.size,
        emptyTemplates: emptyCount,
        parents: onStale ? 2 : 1,
      });
    }

    rows.sort((a, b) => Number(BigInt("0x" + a.timestamp) - BigInt("0x" + b.timestamp)));
    return { rows, feedStats, winnerRow: winnerRow!, firstMatchUs, secondMatchUs, zeroMs, blockMs, prevBlockS, staleHash, staleFeeds };
  }

  /** /api/mining-notify?height=…[&connections=all]: every stored template for a height. */
  miningNotify(_nowS: number, height: number, connectionsAll = false): Template[] {
    const { rows } = this.heightBundle(height);
    if (!connectionsAll) return rows;
    return rows.map((row, idx) => ({ ...row, conns: idx % 3 === 0 ? ["a", "b"] : ["a"] }));
  }

  /** /api/block-template-matches?height=…: verified template matches for the block at `height`. */
  blockTemplateMatches(_nowS: number, height: number) {
    const { firstMatchUs, secondMatchUs, blockMs } = this.heightBundle(height);
    return {
      height,
      blocks: [
        {
          hash: this.prevHash(height),
          pool: this.pools[0].name,
          seen_ms: blockMs,
          transactions_known: true,
          coinbase_known: true,
          state: "verified",
          matches: [
            { pool: this.pools[0].name, connection: "a", first_us: String(firstMatchUs), timing: true, lat_ms: 28, lat_m: "tcp", templates: 2, coinbase: "coinbase" },
            { pool: this.pools[0].name, connection: "b", first_us: String(firstMatchUs + 45_000), timing: true, lat_ms: 52, lat_m: "tcp", templates: 1, coinbase: "layout" },
            { pool: this.pools[1].name, connection: "a", first_us: String(secondMatchUs), timing: true, lat_ms: 35, lat_m: "tcp", templates: 1, coinbase: "merkle" },
          ],
          closest: null,
        },
      ],
    };
  }

  /** /api/block-coinbase?height=…: the block's coinbase bytes (framed by the winning template) and real txid. */
  blockCoinbase(_nowS: number, height: number) {
    const { winnerRow } = this.heightBundle(height);
    const coinbase = winnerRow.coinbase1 + winnerRow.extranonce1 + "00".repeat(winnerRow.extranonce2_length) + winnerRow.coinbase2;
    const h1 = createHash("sha256").update(Buffer.from(coinbase, "hex")).digest();
    const txid = createHash("sha256").update(h1).digest().reverse().toString("hex");
    return {
      height,
      blocks: [{ hash: this.prevHash(height), txid, coinbase }],
    };
  }

  /** /api/height-digest?height=…: full height digest for the redesigned Block page. */
  heightDigest(nowS: number, height: number) {
    const { feedStats, firstMatchUs, secondMatchUs, zeroMs, blockMs, prevBlockS, staleHash, staleFeeds } = this.heightBundle(height);
    const tip = this.tipAt(nowS);
    const durationMs = blockMs - prevBlockS * 1000;
    const minutes = durationMs / 60_000;
    return {
      height,
      tip_height: tip,
      generated_at: Math.round(nowS * 1000),
      state: "mined",
      final: true,
      previous_block_seen_ms: prevBlockS * 1000,
      first_template_ms: zeroMs,
      duration_ms: durationMs,
      block: {
        hash: this.prevHash(height),
        pool: this.pools[0].name,
        identified_by: "address",
        template_creator: null,
        seen_ms: blockMs,
        seen_via: "zmq",
        time_ms: blockMs - 4000,
        transactions: 3120,
        size: 1_540_000,
        weight: 3_992_000,
        findings: [],
        match: {
          state: "verified",
          feeds: [
            { feed: this.pools[0].name, connections: ["a", "b"], lead_ms: Math.round(blockMs - firstMatchUs / 1000), templates: 3, coinbase: "coinbase" },
            { feed: this.pools[1].name, connections: ["a"], lead_ms: Math.round(blockMs - secondMatchUs / 1000), templates: 1, coinbase: "merkle" },
          ],
          closest: null,
        },
      },
      feeds: feedStats.map((f) => ({
        feed: f.feed,
        connections: 2,
        templates: f.templates,
        sets: f.sets,
        empty_templates: f.emptyTemplates,
        empty_ms: f.emptyMs,
        first_ms: f.firstMs,
        reliable: f.reliable,
        parents: f.parents,
        templates_per_min: Math.round((f.templates / minutes) * 100) / 100,
        sets_per_min: Math.round((f.sets / minutes) * 100) / 100,
        base: { heights: 20, templates_per_min: 1.2, sets_per_min: 1.1, empty_ms: 400, first_ms: 120 },
      })),
      absent_feeds: [],
      parents: [
        { hash: this.prevHash(height - 1), kind: "active", pool: null, feeds: this.opts.pools, templates: this.opts.pools * this.opts.templatesPerHeight - staleFeeds.length, names: [] },
        { hash: staleHash, kind: "stale", pool: this.pools[5 % this.opts.pools].name, feeds: staleFeeds.length, templates: staleFeeds.length, names: staleFeeds },
      ],
      pairs: [{ feeds: [this.pools[0].name, this.pools[1].name], shared: 6, of: 10, prev: [18, 20] }],
      pairs_omitted: 0,
      forks: {
        tip_height: tip,
        episodes: [{ parent: staleHash, kind: "stale", feeds: staleFeeds, templates: staleFeeds.length, duration_ms: 45_000, link: `/forks/${height}` }],
      },
      baseline: {
        from_height: height - 20,
        to_height: height - 1,
        heights: 20,
        blocks: 20,
        feeds: { median: this.opts.pools, min: this.opts.pools - 1, max: this.opts.pools, n: 20 },
        empty_start_feeds: { median: 15, min: 12, max: 18, n: 20 },
        interval_s: { median: 580, min: 120, max: 1400, n: 20 },
        transactions: { median: 3000, min: 2200, max: 3800, n: 20 },
        size: { median: 1_500_000, min: 1_200_000, max: 1_800_000, n: 20 },
        findings: 0,
        match: { verified: 14, empty_block: 0, no_match: 6, unknown: 0 },
        match_lead_s: { median: 12.5, min: 1.2, max: 45.0, n: 14 },
        forks: 0,
      },
      departures: [
        { kind: "fork", parent: staleHash, parent_kind: "stale", feeds: staleFeeds.length, templates: staleFeeds.length, prev: 0 },
        { kind: "empty_long", feed: this.pools[4].name, value_ms: 18_000, median_ms: 400, max_ms: 2100 },
      ],
      links: { page: `/height/${height}`, text: `/llms/height/${height}`, forks: `/forks/${height}` },
    };
  }

  /** /api/off-mempool: 2,016 synthetic blocks with a few gaps and per-provider groupings, for /v/off-mempool perf. */
  offMempool(nowS: number, range = "1e") {
    const r = rng(this.opts.seed + 29);
    const tip = this.tipAt(nowS);
    const count = range === "1e" ? 2016 : 4032;
    const recordFrom = tip - count + 1;
    const providers = this.pools.slice(0, 10).map((p) => ({ name: p.name, kind: "producer" as const, pools: [p.name] }));
    const rows: [number, string, number | null, number | null, number, number][] = [];
    const row_provider: (number | null)[] = [];
    for (let i = 0; i < count; i++) {
      const h = recordFrom + i;
      const pi = i % providers.length;
      const t = this.blockTime(h);
      if (i < 6) {
        rows.push([h, providers[pi].name, 2000, null, 3, t]);
      } else if (i === 500) {
        rows.push([h, providers[pi].name, null, null, 1, t]);
      } else if (i > 500 && i <= 506) {
        rows.push([h, providers[pi].name, 2000, null, 3, t]);
      } else {
        const txs = 1500 + Math.floor(r() * 2000);
        const off = pi === 0 ? Math.floor(txs * (0.05 + r() * 0.2)) : Math.floor(r() * 12);
        rows.push([h, providers[pi].name, txs, off, 0, t]);
      }
      row_provider.push(pi);
    }
    return {
      enabled: true,
      supported: true,
      range,
      tip_height: tip,
      from_height: recordFrom,
      record_from: recordFrom,
      after_gap_blocks: 6,
      policy_split: false,
      resync_checked: true,
      generated_at: Math.round(nowS * 1000),
      rows,
      providers,
      row_provider,
    };
  }
}
