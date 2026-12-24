"use client";

import React, { useCallback, useMemo, useState } from "react";
import type { SortedRow } from "@/types/tableTypes";
import type { BlockMatches } from "@/lib/blockTemplateMatches";
import { matchesByPool } from "@/lib/blockTemplateMatches";
import { blockCoinbase, btc8, extranonceLayout, leadingText, type CoinbaseOutput } from "@/lib/blockCoinbase";
import { poolForAddress, poolLine } from "@/lib/poolAddresses";
import { usePoolAddresses, type StoredCoinbase } from "@/visuals/framework/data";
import { ScriptMap } from "./CoinbaseScriptMap";
import { InfoTip } from "@/components/TouchTooltip";
import { tipAttrs } from "@/lib/touchTooltip";
import h from "./home/Home.module.css";
import b from "./BlockPage.module.css";

// The Block page's Coinbase card (#478): the mined block's own coinbase transaction, every field decoded
// (lib/blockCoinbase.ts on the one coinbase parser): ids and sizes, the input and its scriptSig byte map
// (./CoinbaseScriptMap.tsx), every output with its address, the pool it pays and OP_RETURN data decoded, what the
// coinbase claims in fees, and the raw bytes. Data from /api/block-coinbase; docs/methodology.md, "The Block page".

const fmt = (n: number) => n.toLocaleString("en-US");
const hex8 = (n: number) => n.toString(16).padStart(8, "0");
const ZERO = "0".repeat(64);
const TYPE: Record<CoinbaseOutput["type"], string> = {
  p2pkh: "P2PKH", p2sh: "P2SH", p2wpkh: "P2WPKH", p2wsh: "P2WSH", p2tr: "P2TR", witness: "witness (future version)",
  p2pk: "P2PK", multisig: "bare multisig", op_return: "OP_RETURN", nonstandard: "nonstandard",
};
const WITNESS_HINT = "The coinbase is stored without its witness. A block with a witness commitment must give its coinbase exactly one 32-byte witness item (BIP141), so the marker and flag, and the witness's size, follow from the commitment; the 32 bytes themselves aren't stored.";

function locktimeText(n: number): string {
  if (n === 0) return "0 (none)";
  return n < 500_000_000 ? `${fmt(n)} (a height)` : `${fmt(n)} (${new Date(n * 1000).toISOString().replace(".000Z", "Z")})`;
}

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  const copy = useCallback(() => {
    navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1200); }, () => {});
  }, [text]);
  return <button type="button" className={b.copy} onClick={copy} title={`Copy ${label}`}>{done ? "copied" : "copy"}</button>;
}

function OutputData({ o }: { o: CoinbaseOutput }) {
  const d = o.opReturn;
  if (!d) {
    return o.address ? <span className={b.brk}>{o.address}</span> : <span className={`${b.brk} ${h.dim}`}>{o.scriptHex || "(empty script)"}</span>;
  }
  const lead = d.id === "unknown" ? leadingText(d.dataHex) : "";
  return (
    <div className={b.opr}>
      <div>
        <b>{d.protocol}</b>{d.chain && d.chain !== d.protocol ? <span className={h.dim}> · {d.chain}</span> : null}
        <InfoTip text={`How it was identified: ${d.confidence}`} className={h.dim}> · {d.confidence}</InfoTip>
      </div>
      {d.fields.filter(f => d.id !== "unknown" || f.label !== "Leading text").map((f, i) => (
        <div key={i} className={b.brk} {...tipAttrs(f.hint)}><span className={h.dim}>{f.label}</span> {f.value}</div>
      ))}
      {lead && <div className={b.brk}><span className={h.dim}>text</span> &quot;{lead}&quot;</div>}
      {d.error && <div className={h.dim}>{d.error}</div>}
      {(d.id === "unknown" || d.id === "malformed" || d.fields.length === 0) && d.dataHex && (
        <div className={`${b.brk} ${h.dim}`}>{d.dataHex}</div>
      )}
    </div>
  );
}

function One({ stored, height, rows, match, ntime }: {
  stored: StoredCoinbase; height: number; rows: readonly SortedRow[]; match: BlockMatches | undefined; ntime?: number;
}) {
  const poolAddresses = usePoolAddresses();
  const hex = stored.coinbase ?? "";
  const layoutPools = useMemo(() => (match?.state === "verified"
    ? matchesByPool(match.matches, false).filter(r => r.coinbase === "coinbase" || r.coinbase === "layout").map(r => r.pool) : []), [match]);
  const layout = useMemo(() => (hex ? extranonceLayout(hex, rows, layoutPools) : null), [hex, rows, layoutPools]);
  const cb = useMemo(() => blockCoinbase(hex, height, layout, stored.txid, ntime), [hex, height, layout, stored.txid, ntime]);
  const sig = cb.parsed.scriptSig;

  const aux = cb.auxpow;
  const sigBytes = sig ? sig.end - sig.start : 0;
  // one summary line; the definitional fields (wtxid, marker and flag, the null prevout) only in hovers, and a line
  // of their own only when they aren't what a coinbase must have
  const items: [string, React.ReactNode, string?][] = [
    ["size", `${fmt(cb.size)} B · ${fmt(cb.vsize)} vB`, `${fmt(cb.weight)} WU${cb.segwit ? ` · ${fmt(cb.strippedSize)} B without the witness. ${WITNESS_HINT}` : " · no witness"}`],
    ["version", `version ${cb.version !== null ? (cb.version > 0xffff ? `0x${hex8(cb.version)}` : cb.version) : "–"}`, cb.version !== null ? `Transaction version ${cb.version} (0x${hex8(cb.version)})` : undefined],
    ["locktime", `locktime ${cb.locktime !== null ? fmt(cb.locktime) : "–"}`, cb.locktime !== null ? `Locktime ${locktimeText(cb.locktime)}` : undefined],
    ["sequence", `seq ${cb.sequence !== null ? hex8(cb.sequence) : "–"}`, cb.sequence !== null ? `Input sequence 0x${hex8(cb.sequence)}${cb.sequence === 0xffffffff ? " (final)" : ""}` : undefined],
    ["segwit", cb.segwit ? "segwit" : "no witness", cb.segwit ? `Marker and flag 00 01; wtxid ${ZERO.slice(0, 8)}… (all zeros, BIP141). ${WITNESS_HINT}` : "No witness commitment output, so the coinbase carries no witness"],
    ...(cb.mergeMining ? [["merge", `merge mining: ${cb.mergeMining}`, aux
      ? `AuxPoW root ${aux.root}${aux.merkleSize !== undefined ? ` · tree size ${aux.merkleSize}` : ""}${aux.nonce !== undefined ? ` · nonce ${aux.nonce}` : ""}`
        + `${aux.knownSlots.length ? ` · slots if present: ${aux.knownSlots.map(k => `${k.name} ${k.slot}`).join(", ")}` : ""}${aux.problems.length ? ` · ${aux.problems.join("; ")}` : ""}`
      : undefined] as [string, React.ReactNode, string?]] : []),
  ];
  const odd: string[] = [];
  if (cb.txidMatches === false) odd.push("the bytes don't hash to the stored txid");
  if (!cb.nullPrevout) odd.push("the input is not a null prevout");
  if (sig && sig.height === null) odd.push("no BIP34 height in the scriptSig");
  else if (sig && sig.height !== height) odd.push(`the scriptSig's height is ${fmt(sig.height!)}, not this height`);
  if (aux?.problems.length) odd.push(`AuxPoW: ${aux.problems.join("; ")}`);
  const enText = cb.layout ? `extranonce ${cb.layout.en1} + ${cb.layout.en2} B` : "extranonce position not known";
  const enTitle = cb.layout
    ? `Bytes ${cb.layout.start}–${cb.layout.start + cb.layout.en1 + cb.layout.en2}: extranonce1 ${cb.layout.en1} B + extranonce2 ${cb.layout.en2} B. `
      + (cb.layout.exact ? `From ${cb.layout.pool}'s template at this height: its coinbase1 and coinbase2 frame this coinbase byte for byte (observed)`
        : `From the layout of ${cb.layout.pool}'s template at this height, whose transactions match the block (inferred: same lengths, other bytes differ)`)
    : "No template at this height has this coinbase's layout, so the extranonce bytes can't be told from the rest";

  return (
    <div className={b.cb}>
      <div className={b.cbLine}>
        <span>
          <InfoTip text={cb.txidMatches ? `txid ${cb.txid}: hashed from the bytes; equals the stored txid` : `txid ${cb.txid ?? stored.txid ?? "–"}`}>
            <span className={h.dim}>txid</span> <span className={b.mono}>{(cb.txid ?? stored.txid ?? "–").slice(0, 16)}…</span>
          </InfoTip>
          {cb.txid && <Copy text={cb.txid} label="the txid" />}
        </span>
        {items.map(([k, v, title]) => <InfoTip key={k} text={title}>{v}</InfoTip>)}
      </div>
      {odd.length > 0 && <p className={`${h.note} ${b.cbOdd}`}>Unusual: {odd.join(" · ")}</p>}

      <div className={b.cbSub}>
        scriptSig <span className={h.dim}>{fmt(sigBytes)} B{sigBytes > 100 ? " (over the 100-byte limit)" : ""} · </span>
        <InfoTip text={enTitle} className={h.dim}>{enText}</InfoTip>
      </div>
      <ScriptMap hex={cb.hex} parsed={cb.parsed} segments={cb.segments} ntimeSec={ntime} mined compact />

      <div className={b.cbSub}>outputs <span className={h.dim}>{cb.outputs.length}</span></div>
      <div className={b.outs} role="table" aria-label="Coinbase outputs">
        <div role="row" className={`${b.out} ${b.outHead}`}>
          <span role="columnheader">#</span><span role="columnheader" className={b.num}>btc</span><span role="columnheader">type</span>
          <span role="columnheader">address · data</span><span role="columnheader">pays</span>
        </div>
        {cb.outputs.map(o => {
          const pool = o.address ? poolLine(poolForAddress(o.address, poolAddresses)) : null;
          return (
            <div role="row" key={o.index} className={b.out}>
              <span role="cell" className={h.dim}>{o.index}</span>
              <span role="cell" className={b.num}>{btc8(o.sats)}</span>
              <span role="cell" className={b.otype}>{TYPE[o.type]}</span>
              <span role="cell" className={b.odata}><OutputData o={o} /></span>
              <span role="cell" className={b.opool}>{pool ?? (o.address ? <span className={h.dim}>–</span> : null)}</span>
            </div>
          );
        })}
        <div className={b.sums} {...tipAttrs("Total output minus the block subsidy (50 BTC halved every 210,000 blocks): the fees the coinbase claims (a coinbase may claim less than the block's fees, never more)")}>
          <span className={b.num}>{btc8(cb.totalSats)}</span>
          <span><span className={h.dim}>total = subsidy</span> {btc8(cb.subsidySats)} <span className={h.dim}>+ fees</span> {btc8(cb.feesSats)}</span>
        </div>
      </div>

      <details className={b.cbRaw}>
        <summary>raw coinbase <span className={h.dim}>{fmt(cb.strippedSize)} bytes{cb.segwit ? ", without the witness" : ""}</span></summary>
        <div className={b.rawHex}>{cb.hex}</div>
        <Copy text={cb.hex} label="the raw coinbase" />
      </details>
      {!cb.ok && cb.error && <p className={h.note}>Parsing stopped: {cb.error}</p>}
    </div>
  );
}

export default function BlockCoinbase({ height, blocks, error, activeHash, rows, matches, ntime }: {
  height: number; blocks: StoredCoinbase[] | null; error: string | null; activeHash: string | null;
  rows: readonly SortedRow[]; matches: BlockMatches[] | null; ntime?: number;
}) {
  // the active chain's block first
  const list = useMemo(() => (blocks ? [...blocks].sort((x, y) => Number(y.hash === activeHash) - Number(x.hash === activeHash)) : null), [blocks, activeHash]);
  if (list && list.length === 0) return null;
  return (
    <section className={`${h.card} ${b.cbCard}`} aria-label="Coinbase">
      <div className={h.cardHead}><h2>Coinbase</h2></div>
      {!list ? <p className={h.note}>{error ?? "Loading…"}</p> : list.map(x => (
        <div key={x.hash}>
          {list.length > 1 && <p className={`${h.note} ${b.mono}`} {...tipAttrs(x.hash)}>block …{x.hash.slice(-12)}{x.hash === activeHash ? "" : " (not on our best chain)"}</p>}
          {x.coinbase ? <One stored={x} height={height} rows={rows} match={matches?.find(m => m.hash === x.hash)} ntime={x.hash === activeHash ? ntime : undefined} />
            : <p className={h.note}>This block&apos;s coinbase isn&apos;t stored yet.</p>}
        </div>
      ))}
    </section>
  );
}
