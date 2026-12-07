"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Info } from "lucide-react";
import { fmtInt } from "@/lib/forksPath";
import type { TemplateProviders } from "@/lib/templateProviders";
import {
  DEFAULT_PROVIDERS_RANGE, PROVIDER_RANGES, chartLegend, columnSegments, epochColumns, epochDates, epochDetail, epochHeights,
  defaultEpoch, epochPath, lastFullEpoch, plural, poolColours, rangeOfEpoch, type EpochColumn, type PoolColours, type ProviderRow,
  type ProvidersRange, type SegmentKind,
} from "@/lib/providersPage";

/**
 * Template providers (/providers, /providers/<height>): who builds the templates, on a block-height axis.
 *
 *   the chart     block share per template provider, one column per difficulty epoch, the current epoch so far last
 *   one epoch     each provider with its blocks, the feeds it serves and the pools its templates pay (the last full
 *                 epoch unless a column is picked; the address follows the pick, so it can be shared)
 *
 * It reads /api/template-providers (lib/templateProviders.ts; docs/methodology.md, "Template providers") and draws
 * with what lib/providersPage.ts works out. A colour is the API's, so it is the same provider in every column and on
 * the preview card. Never a payout address or script.
 */

const METHODOLOGY = "https://github.com/bboerst/stratum-work/blob/main/docs/methodology.md#template-providers";
const RANGE_LABEL: Record<ProvidersRange, string> = { "6e": "12,096 blocks", "26e": "52,416 blocks", all: "All" };
const RANGE_TEXT: Record<ProvidersRange, string> = { "6e": "last 12,096 blocks", "26e": "last 52,416 blocks", all: "all counted history" };

type Api = TemplateProviders & { range?: string; generated_at?: number };
type Loaded = { data: Api } | { missing: true } | { error: string };

// A provider whose templates pay several pools is hatched, here and in the API (`hatched`). A pool's blocks whose
// templates we didn't collect are outlined in its colour (no provider: we can't see who built them).
const HATCH = "repeating-linear-gradient(135deg, transparent 0 3px, rgba(0,0,0,0.3) 3px 5px)";
type Kind = SegmentKind | ProviderRow["kind"];
const paint = (colour: string, kind: Kind, hatched: boolean): React.CSSProperties =>
  kind === "unplaced" || kind === "other" ? {}
    : kind === "uncollected" ? { backgroundColor: `${colour}2e`, boxShadow: `inset 0 0 0 1.5px ${colour}` }
      : { backgroundColor: colour, backgroundImage: hatched ? HATCH : undefined };
const unplacedClass = (kind: Kind) => (kind === "unplaced" || kind === "other" ? "bg-foreground/15" : "");
const UNCOLLECTED_HINT = "Templates not collected: none of our feeds' templates paid this pool in this epoch, so its template provider is unknown.";

function Swatch({ colour, kind, hatched, neutral = false }: { colour: string; kind: Kind; hatched: boolean; neutral?: boolean }) {
  // neutral: the legend's one entry for the outline, in no pool's colour
  if (neutral) return <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-sm border border-foreground/60 bg-foreground/10" />;
  return <span aria-hidden className={`inline-block h-2.5 w-2.5 shrink-0 rounded-sm ${unplacedClass(kind)}`} style={paint(colour, kind, hatched)} />;
}

// --- the chart --------------------------------------------------------------------------------------------------------
function EpochChart({ cols, legend, selected, onPick }: {
  cols: EpochColumn[]; legend: TemplateProviders["legend"]; selected: number | null; onPick: (first: number) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const colours = useMemo(() => poolColours(legend), [legend]);
  const stacks = useMemo(() => cols.map(c => columnSegments(c, colours)), [cols, colours]);
  const items = useMemo(() => chartLegend(cols, legend), [cols, legend]);
  const hatched = stacks.some(s => s.some(x => x.hatched));
  const n = cols.length;
  const step = Math.ceil(n / 6);
  const tip = hover !== null ? cols[hover] : null;
  const tipRows = useMemo(() => (tip ? epochDetail(tip, colours).rows : []), [tip, colours]);
  return (
    <section className="mb-8" aria-label="Block share per template provider, by difficulty epoch">
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        {items.map(l => (
          <span key={l.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <Swatch colour={l.colour} kind={l.kind} hatched={false} neutral={l.kind === "uncollected"} />{l.name}
          </span>
        ))}
        {hatched && (
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-foreground/65">
            <span aria-hidden className="inline-block h-2.5 w-2.5 rounded-sm bg-foreground/40" style={{ backgroundImage: HATCH }} />templates pay several pools
          </span>
        )}
      </div>
      <div className="flex gap-2">
        <div className="flex h-56 w-8 shrink-0 flex-col justify-between text-right text-[10px] leading-none text-foreground/55" aria-hidden>
          <span>100%</span><span>50%</span><span>0</span>
        </div>
        <div className="relative min-w-0 flex-1">
          <div className="flex h-56 items-stretch gap-px sm:gap-0.5" onPointerLeave={() => setHover(null)}>
            {cols.map((c, i) => (
              <button key={c.first} type="button" aria-pressed={selected === c.first}
                aria-label={`${epochHeights(c)}: ${plural(c.blocks, "block")}`}
                className={`relative flex min-w-0 flex-1 cursor-pointer flex-col-reverse gap-px ${c.complete ? "" : "ml-1 sm:ml-2"} ${hover === i ? "outline-2 outline-offset-1 outline-foreground/70" : ""}`}
                onPointerEnter={e => { if (e.pointerType === "mouse") setHover(i); }} onFocus={() => setHover(i)} onBlur={() => setHover(null)}
                onClick={() => onPick(c.first)}>
                {stacks[i].map(s => (
                  <span key={s.key} className={`block w-full ${unplacedClass(s.kind)}`} style={{ flex: `${s.n} 0 0`, ...paint(s.colour, s.kind, s.hatched) }} />
                ))}
              </button>
            ))}
          </div>
          {/* the block-height axis: an epoch's first height; the picked epoch is marked */}
          <div className="mt-1 flex h-1 gap-px sm:gap-0.5" aria-hidden>
            {cols.map(c => <span key={c.first} className={`min-w-0 flex-1 ${c.complete ? "" : "ml-1 sm:ml-2"} ${selected === c.first ? "bg-foreground" : ""}`} />)}
          </div>
          <div className="relative mt-1 h-4 text-[10px] text-foreground/55" aria-hidden>
            {cols.map((c, i) => (c.complete && i % step === 0 && (step === 1 || i < n - 2)
              ? <span key={c.first} className={`absolute font-mono ${i / n > 0.7 ? "max-sm:hidden" : ""}`} style={{ left: `${(i / n) * 100}%` }}>{fmtInt(c.first)}</span> : null))}
            {n > 0 && !cols[n - 1].complete && <span className="absolute right-0">so far</span>}
          </div>
          {tip && hover !== null && (
            <div role="status" className="pointer-events-none absolute top-0 z-20 w-80 max-w-[calc(100vw-2rem)] rounded-md border border-border bg-card p-2.5 text-xs shadow-lg"
              style={hover < n / 2 ? { left: `calc(${((hover + 1) / n) * 100}% + 6px)` } : { right: `calc(${((n - hover) / n) * 100}% + 6px)` }}>
              <div className="font-mono font-semibold">{epochHeights(tip)}</div>
              <div className="mb-1.5 text-[11px] text-foreground/60">
                {epochDates(tip.title)}{tip.complete ? "" : ` · ${fmtInt(tip.blocks)} of 2,016 blocks`}
              </div>
              {tipRows.map(r => (
                <div key={r.key} className="flex items-center gap-1.5 leading-5">
                  <Swatch colour={r.colour} kind={r.kind} hatched={r.hatched} />
                  <span className="min-w-0 flex-1 truncate">{r.name}{r.kind === "uncollected" ? <span className="text-foreground/55"> · not collected</span> : null}</span>
                  <span className="font-mono text-foreground/60">{fmtInt(r.blocks)}</span>
                  <span className="w-11 text-right font-mono">{r.share}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// --- one epoch --------------------------------------------------------------------------------------------------------
const PROVIDER_HINT = "Modelled from identical transaction sets. The name is a label (the pool with the most blocks), not who runs it.";
const NO_FEED_HINT = "No feed is listed here: a feed is listed under the provider of its largest part in the epoch.";
const OTHER_TEXT: Record<string, string> = {
  "not on our feeds": "pools we didn't collect templates from",
  unidentified: "no pool identified in the coinbase",
};

function Row({ r }: { r: ProviderRow }) {
  return (
    <div role="row" className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-b border-border/60 py-2.5 sm:grid-cols-[minmax(0,13rem)_minmax(0,12rem)_minmax(0,1fr)_minmax(0,1fr)] sm:items-start">
      <div role="cell" className="flex min-w-0 items-center gap-2 text-sm" title={r.kind === "producer" ? PROVIDER_HINT : r.kind === "uncollected" ? UNCOLLECTED_HINT : undefined}>
        <Swatch colour={r.colour} kind={r.kind} hatched={r.hatched} />
        <span className="truncate font-medium">{r.name}</span>
      </div>
      <div role="cell" className="min-w-0">
        <div className="flex items-baseline gap-2 font-mono text-xs">
          <span className="font-semibold">{r.share}</span>
          <span className="text-foreground/55">{plural(r.blocks, "block")}</span>
        </div>
        <div className="mt-1 h-1.5 w-full rounded-full bg-foreground/10" aria-hidden>
          <div className={`h-full rounded-full ${unplacedClass(r.kind) && "bg-foreground/40"}`} style={{ width: `${Math.max(1, r.width * 100)}%`, ...paint(r.colour, r.kind, false) }} />
        </div>
      </div>
      {r.kind === "producer" ? (
        <>
          <div role="cell" className="flex min-w-0 items-start gap-2 text-xs">
            <span className="w-10 shrink-0 pt-0.5 text-foreground/50 sm:hidden">serves</span>
            {r.feeds.length === 0 ? <span className="pt-0.5 text-foreground/50" title={NO_FEED_HINT}>—</span> : (
              <span className={`inline-flex flex-wrap gap-0.5 ${r.feeds.length > 1 ? "rounded border border-foreground/30 p-px" : ""}`}
                title={r.feeds.length > 1 ? `One template provider serves these feeds: ${r.feeds.join(", ")}` : undefined}>
                {r.feeds.map(f => <span key={f} className="rounded-sm bg-foreground/10 px-1.5 py-0.5">{f}</span>)}
              </span>
            )}
          </div>
          <div role="cell" className="flex min-w-0 items-start gap-2 text-xs text-foreground/75">
            <span className="w-10 shrink-0 pt-0.5 text-foreground/50 sm:hidden">pays</span>
            <span className="pt-0.5">{r.pays.join(", ") || "—"}</span>
          </div>
        </>
      ) : r.kind === "miner" ? (
        <div role="cell" className="min-w-0 pt-0.5 text-xs text-foreground/60 sm:col-span-2">
          <details>
            <summary className="cursor-pointer">the miner chose the transactions{r.via.length ? ` · mined through ${r.via.join(", ")}` : ""}</summary>
            <p className="mt-1 break-words">Template creators, by blocks: {r.creators || "none named"}</p>
          </details>
        </div>
      ) : r.kind === "uncollected" ? (
        <div role="cell" className="min-w-0 pt-0.5 text-xs text-foreground/60 sm:col-span-2" title={UNCOLLECTED_HINT}>
          templates not collected · its template provider is unknown
        </div>
      ) : (
        <div role="cell" className="min-w-0 pt-0.5 text-xs text-foreground/60 sm:col-span-2">
          {OTHER_TEXT[r.name] ?? ""}{r.others ? `: ${r.others}` : ""}
        </div>
      )}
    </div>
  );
}

function EpochDetail({ col, cols, colours, isLastFull, onPick }: {
  col: EpochColumn; cols: EpochColumn[]; colours: PoolColours; isLastFull: boolean; onPick: (first: number) => void;
}) {
  const d = useMemo(() => epochDetail(col, colours), [col, colours]);
  const i = cols.indexOf(col);
  const step = (to: EpochColumn | undefined, label: string, Icon: typeof ChevronLeft) => (
    <button type="button" disabled={!to} onClick={() => to && onPick(to.first)} aria-label={label} title={label}
      className="rounded border border-border p-1 text-foreground/70 hover:bg-foreground/5 disabled:opacity-30">
      <Icon className="h-3.5 w-3.5" />
    </button>
  );
  return (
    <section aria-label="One epoch's template providers">
      <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex gap-1">{step(cols[i - 1], "The epoch before", ChevronLeft)}{step(cols[i + 1], "The next epoch", ChevronRight)}</span>
        <h2 className="font-mono text-sm font-semibold" title={epochDates(col.title)}>{epochHeights(col)}</h2>
        <span className="text-xs text-foreground/60">
          {col.complete ? (isLastFull ? "last full epoch" : "") : `${fmtInt(col.blocks)} of 2,016 blocks`}
        </span>
      </div>
      <p className="mb-2 text-xs text-foreground/60">
        {plural(d.providers, "template provider")} with blocks · {plural(d.feeds, "feed")} · {d.shared === 0 ? "none serves more than one feed"
          : `${fmtInt(d.shared)} ${d.shared === 1 ? "serves" : "serve"} more than one feed`}
      </p>
      <div role="table" className="border-t border-border/60">
        <div role="row" className="hidden grid-cols-[minmax(0,13rem)_minmax(0,12rem)_minmax(0,1fr)_minmax(0,1fr)] gap-x-4 border-b border-border/60 py-1.5 text-[11px] uppercase tracking-wider text-foreground/50 sm:grid">
          <span role="columnheader">Template provider</span><span role="columnheader">Blocks</span>
          <span role="columnheader">Feeds it serves</span><span role="columnheader">Pools its templates pay</span>
        </div>
        {d.rows.map(r => <Row key={r.key} r={r} />)}
      </div>
    </section>
  );
}

// --- the page ---------------------------------------------------------------------------------------------------------
interface View { range: ProvidersRange; answer: Loaded | null; picked: number | null; note: string | null }

async function fetchRange(r: ProvidersRange): Promise<Loaded> {
  try {
    const res = await fetch(`/api/template-providers?range=${r}`);
    if (res.status === 404) return { missing: true };
    const body = await res.json();
    return res.ok ? { data: body as Api } : { error: body?.error ?? `HTTP ${res.status}` };
  } catch (e) {
    return { error: String(e) };
  }
}

/**
 * initial: what a link opens, read on the server: the epoch (its first height) of /providers/<height>, and the range
 * (?range=… on /providers; otherwise the default, all counted history).
 */
export default function Providers({ initial = null }: { initial?: { first: number | null; range: ProvidersRange | null } | null }) {
  const initialRange = initial?.range ?? DEFAULT_PROVIDERS_RANGE, initialFirst = initial?.first ?? null;
  const [view, setView] = useState<View>({ range: initialRange, answer: null, picked: initialFirst, note: null });
  // each range's last good answer (switching back is instant), and the latest request (a late answer is dropped)
  const answers = useRef<Partial<Record<ProvidersRange, Loaded>>>({});
  const latest = useRef(0);

  // Show a range with an epoch picked (or none): when the range doesn't have the epoch (a link to an older one), the
  // next wider one is read; all history without it says so and shows the last full epoch.
  const open = useCallback(async (from: ProvidersRange, want: number | null) => {
    const id = ++latest.current;
    for (let range = from; ;) {
      const answer = answers.current[range] ?? await fetchRange(range);
      if (id !== latest.current) return;
      if ("data" in answer) answers.current[range] = answer;
      const has = want === null || !("data" in answer) || epochColumns(answer.data).some(c => c.first === want);
      const wider = PROVIDER_RANGES[PROVIDER_RANGES.indexOf(range) + 1];
      if (!has && wider) { range = wider; continue; }
      setView({ range, answer, picked: has ? want : null, note: has ? null : `No transaction sets are counted for the epoch at ${fmtInt(want!)}` });
      return;
    }
  }, []);
  useEffect(() => { open(initialRange, initialFirst); }, [open, initialRange, initialFirst]);

  const { range, answer, picked, note } = view;
  const data = answer && "data" in answer ? answer.data : null;
  const cols = useMemo(() => (data ? epochColumns(data) : []), [data]);
  const lastFull = useMemo(() => lastFullEpoch(cols), [cols]);
  const pickedCol = picked !== null ? cols.find(c => c.first === picked) ?? null : null;
  const colours = useMemo(() => poolColours(data?.legend ?? []), [data]);

  // Keep the address on what's shown (shareable): history.replaceState, which Next.js keeps in step with its router.
  useEffect(() => {
    if (!data || (picked !== null && !pickedCol)) return;
    const next = picked !== null ? epochPath(picked) : range === DEFAULT_PROVIDERS_RANGE ? "/providers" : `/providers?range=${range}`;
    if (window.location.pathname + window.location.search !== next) window.history.replaceState(null, "", next);
  }, [data, picked, pickedCol, range]);

  const pick = (first: number) => setView(v => ({ ...v, picked: first, note: null }));
  const chooseRange = (r: ProvidersRange) => {
    if (r === range) return;
    // a picked epoch stays picked while the new range has it; otherwise the page goes back to the last full epoch
    const smallest = pickedCol ? rangeOfEpoch(pickedCol.first, cols) : null;
    const keep = smallest && PROVIDER_RANGES.indexOf(r) >= PROVIDER_RANGES.indexOf(smallest) ? picked : null;
    setView({ range: r, answer: answers.current[r] ?? null, picked: keep, note: null });
    open(r, keep);
  };

  // unless one is picked: the current epoch once it has a day's blocks, else the last full one (defaultEpoch)
  const shownCol = pickedCol ?? defaultEpoch(cols);
  const rangePicker = (
    <div className="ml-auto inline-flex overflow-hidden rounded-full border border-border text-xs" role="group" aria-label="Range">
      {PROVIDER_RANGES.map(r => (
        <button key={r} onClick={() => chooseRange(r)} aria-pressed={range === r}
          className={`px-3 py-1.5 transition-colors ${range === r ? "bg-foreground/10" : "text-foreground/60 hover:bg-foreground/5"}`}>
          {RANGE_LABEL[r]}
        </button>
      ))}
    </div>
  );

  let body: React.ReactNode;
  if (!answer) body = <p className="py-12 text-center text-sm text-foreground/60">Loading…</p>;
  else if ("error" in answer) body = <p className="text-sm text-red-500">{answer.error}</p>;
  else if ("missing" in answer || cols.length === 0 || !shownCol) {
    body = <p className="text-sm text-foreground/60">No transaction sets are counted on this deployment yet, so there are no template providers to show.</p>;
  } else {
    body = (
      <>
        <EpochChart cols={cols} legend={data!.legend} selected={shownCol.first} onPick={pick} />
        {note && <p className="-mt-4 mb-4 text-xs text-foreground/60">{note}</p>}
        <EpochDetail col={shownCol} cols={cols} colours={colours} isLastFull={shownCol === lastFull} onPick={pick} />
        <ul className="mt-6 max-w-4xl list-disc space-y-1 pl-4 text-xs text-foreground/60">
          <li>Modelled, per epoch: feeds share a template provider when at least 80% of the smaller one&apos;s transaction sets are identical. Why they match isn&apos;t shown.</li>
          <li>A provider&apos;s name is a label: the pool with the most blocks among those its templates pay. It doesn&apos;t say who runs it.</li>
          <li>A feed alone under a provider shares it with no other feed we collect. A feed we don&apos;t collect could.</li>
          <li>&ldquo;Not on our feeds&rdquo;: blocks of pools we didn&apos;t collect templates from that epoch. A pool with a colour is outlined instead (&ldquo;templates not collected&rdquo;): its provider is unknown. A provider with no block in the epoch isn&apos;t listed.</li>
          {data!.from_height !== null && <li>Transaction sets are counted from block {fmtInt(data!.from_height)}.</li>}
        </ul>
      </>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      <div className="mb-5 flex flex-wrap items-start gap-x-4 gap-y-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            Template providers
            <a href={METHODOLOGY} target="_blank" rel="noreferrer" title="How template providers are modelled"
              className="text-foreground/60 hover:text-foreground" aria-label="Methodology">
              <Info className="h-4 w-4" />
            </a>
          </h1>
          <p className="mt-1 text-sm text-foreground/60">Who builds the templates: block share per template provider · 1 column = 1 epoch · {RANGE_TEXT[range]}</p>
        </div>
        {rangePicker}
      </div>
      {body}
    </div>
  );
}
