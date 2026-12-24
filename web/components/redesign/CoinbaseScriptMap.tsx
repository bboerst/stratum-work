"use client";

import React, { useMemo, useState } from "react";
import { coinbaseHex, parseCoinbase, type ParsedCoinbase, type ScriptSegment, type ScriptSegmentKind } from "@/utils/coinbaseParser";
import { InfoTip } from "@/components/TouchTooltip";
import s from "./CoinbaseScriptMap.module.css";

// The coinbase scriptSig as a byte map, in the redesign's detail panel (#446): each part coloured by what it is (height,
// pool clock, text, merge-mining, extranonce) and decoded on hover, or on a tap on a touch screen (#349). The same
// parser as the template page's map (components/ScriptSigMap.tsx, utils/coinbaseParser.ts). The Block page's Coinbase
// card draws a mined block's scriptSig with ScriptMap (./BlockCoinbase.tsx).

const KINDS: Record<ScriptSegmentKind, { label: string; hint: string }> = {
  height: { label: "Height", hint: "BIP34 block height" },
  time: { label: "Pool time", hint: "A Unix time the pool pushed, close to nTime" },
  tag: { label: "Text", hint: "Printable text (the pool's tag)" },
  auxpow: { label: "AuxPoW", hint: "Merge-mining commitment: magic fabe6d6d, aux root, tree size, nonce" },
  extranonce1: { label: "Extranonce1", hint: "Per connection, assigned by the pool (masked: not the real bytes)" },
  extranonce2: { label: "Extranonce2", hint: "Chosen by the miner for each share (zeros here)" },
  push: { label: "Push", hint: "Script push opcode or length byte" },
  data: { label: "Data", hint: "Other bytes (binary data or opcodes)" },
};

const fmt = (n: number) => n.toLocaleString("en-US");
const iso = (sec: number) => new Date(sec * 1000).toISOString().replace(".000Z", "Z");

interface Props {
  coinbase1: string;
  extranonce1: string;
  extranonce2Length: number;
  coinbase2: string;
  ntime?: string;
}

export default function CoinbaseScriptMap({ coinbase1, extranonce1, extranonce2Length, coinbase2, ntime }: Props) {
  const ntimeSec = ntime && /^[0-9a-fA-F]{1,8}$/.test(ntime) ? parseInt(ntime, 16) : undefined;
  const parsed = useMemo(
    () => parseCoinbase(coinbase1, extranonce1 || "", Number(extranonce2Length), coinbase2, { ntime: ntimeSec }),
    [coinbase1, extranonce1, extranonce2Length, coinbase2, ntimeSec],
  );
  const hex = useMemo(() => coinbaseHex(coinbase1, extranonce1, extranonce2Length, coinbase2) ?? "", [coinbase1, extranonce1, extranonce2Length, coinbase2]);
  return <ScriptMap hex={hex} parsed={parsed} segments={parsed.scriptSig?.segments ?? []} ntimeSec={ntimeSec} />;
}

/** The extranonce's words: a template's (extranonce1 masked, extranonce2 zeros) or a mined block's (its real bytes). */
const EXTRANONCE_MINED: Partial<Record<ScriptSegmentKind, { label: string; hint: string }>> = {
  extranonce1: { label: "Extranonce1", hint: "Assigned by the pool to the miner's connection (as mined; its length from a template's layout)" },
  extranonce2: { label: "Extranonce2", hint: "Chosen by the miner for the share that became the block" },
};

/**
 * The byte map of a parsed coinbase's scriptSig: `segments` (the parser's, or a mined block's with its extranonce
 * split, lib/blockCoinbase.ts). `mined`: the bytes are a mined block's, shown as they are (nothing masked).
 */
export function ScriptMap({ hex, parsed, segments, ntimeSec, mined = false, note, compact = false }: {
  hex: string; parsed: ParsedCoinbase; segments: readonly ScriptSegment[]; ntimeSec?: number; mined?: boolean; note?: React.ReactNode;
  /** One line under the bytes: the legend, replaced by the decoded part while one is hovered; no size/text line. */
  compact?: boolean;
}) {
  const [active, setActive] = useState<number | null>(null);
  const sig = parsed.scriptSig;
  if (!sig) return <div className={s.none}>Coinbase not parseable{parsed.error ? `: ${parsed.error}` : ""}</div>;
  const kind = (k: ScriptSegmentKind) => (mined && EXTRANONCE_MINED[k]) || KINDS[k];

  /** What a segment decodes to, in words. */
  const decode = (seg: ScriptSegment): string => {
    const n = seg.end - seg.start;
    const bytes = `${n} byte${n === 1 ? "" : "s"}`;
    switch (seg.kind) {
      case "height": return sig.height !== null ? `Height ${fmt(sig.height)} (BIP34), ${bytes}` : `Height, ${bytes}`;
      case "time": return sig.time !== null
        ? `Pool time ${iso(sig.time)}${ntimeSec !== undefined ? ` (${sig.time - ntimeSec >= 0 ? "+" : ""}${sig.time - ntimeSec} s vs nTime)` : ""}, ${bytes}`
        : `Pool time, ${bytes}`;
      case "tag": return `Text "${seg.text ?? ""}", ${bytes}`;
      case "auxpow": {
        const a = sig.auxpow;
        if (!a) return `AuxPoW, ${bytes}`;
        return `AuxPoW: aux root ${a.root}${a.merkleSize !== undefined ? `, tree size ${a.merkleSize}` : ""}${a.nonce !== undefined ? `, nonce ${a.nonce}` : ""}${a.magicCount > 1 ? ` (magic appears ${a.magicCount} times: invalid)` : ""}`;
      }
      case "extranonce1": return mined ? `Extranonce1, ${bytes}: ${hex.slice(seg.start * 2, seg.end * 2)}` : `Extranonce1, ${bytes}: per connection, masked here`;
      case "extranonce2": return mined ? `Extranonce2, ${bytes}: ${hex.slice(seg.start * 2, seg.end * 2)}` : `Extranonce2, ${bytes}: the miner's, zeros here`;
      case "push": {
        const op = parseInt(hex.slice(seg.start * 2, seg.start * 2 + 2), 16);
        return op >= 1 && op <= 75 ? `Push of the next ${op} bytes` : `Opcode 0x${hex.slice(seg.start * 2, seg.end * 2)}`;
      }
      case "data": return `Data, ${bytes}: ${hex.slice(seg.start * 2, seg.end * 2)}`;
    }
  };

  const used = new Set(segments.map(x => x.kind));
  const size = sig.end - sig.start;
  const shown = active !== null ? segments[active] : null;
  const legend = (Object.keys(KINDS) as ScriptSegmentKind[]).filter(k => used.has(k)).map(k => (
    <InfoTip key={k} text={kind(k).hint} className={s.lg} underline={false}><i className={`${s.sw} ${s[k]}`} />{kind(k).label}</InfoTip>
  ));
  return (
    <div className={s.wrap}>
      <div className={s.bytes} onMouseLeave={() => setActive(null)}>
        {segments.map((seg, i) => (
          <span
            key={i}
            className={`${s.seg} ${s[seg.kind]} ${active === i ? s.on : ""}`}
            title={decode(seg)}
            onMouseEnter={() => setActive(i)}
            onClick={() => setActive(a => (a === i ? null : i))}
          >
            {seg.kind === "extranonce1" && !mined ? "••".repeat(seg.end - seg.start) : hex.slice(seg.start * 2, seg.end * 2)}
          </span>
        ))}
      </div>
      {compact ? (
        <div className={`${s.decoded} ${s.compact}`} aria-live="polite">
          {shown ? <><b>{kind(shown.kind).label}</b> {decode(shown)}</> : legend}
        </div>
      ) : (
        <>
          <div className={s.decoded} aria-live="polite">
            {shown ? <><b>{kind(shown.kind).label}</b> {decode(shown)}</> : <span className={s.dimText}>Hover or tap a part to decode it</span>}
          </div>
          <div className={s.legend}>{legend}</div>
          <div className={s.meta}>
            {size} bytes{size > 100 ? " (over Bitcoin's 100-byte limit)" : ""}
            {sig.tags.length > 0 && <> · text: {sig.tags.map(t => t.text).join(" · ")}</>}
            {parsed.extranonceIn.length > 0 && <> · extranonce in {parsed.extranonceIn.join(" + ")}</>}
            {!parsed.ok && parsed.error && <> · {parsed.error}</>}
            {note}
          </div>
        </>
      )}
    </div>
  );
}
