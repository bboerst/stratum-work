"use client";

import React, { useCallback, useMemo, useState } from "react";
import type { SortedRow } from "@/types/tableTypes";
import type { BlockMatches } from "@/lib/blockTemplateMatches";
import { matchesByPool } from "@/lib/blockTemplateMatches";
import { blockCoinbase, btc8, extranonceLayout, leadingText, type CoinbaseOutput } from "@/lib/blockCoinbase";
import { poolForAddress, poolLine } from "@/lib/poolAddresses";
import { usePoolAddresses, type StoredCoinbase } from "@/visuals/framework/data";
import { ScriptMap } from "./CoinbaseScriptMap";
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
        <span className={h.dim} title={`How it was identified: ${d.confidence}`}> · {d.confidence}</span>
      </div>
      {d.fields.filter(f => d.id !== "unknown" || f.label !== "Leading text").map((f, i) => (
        <div key={i} className={b.brk} title={f.hint}><span className={h.dim}>{f.label}</span> {f.value}</div>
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

  const facts: [string, React.ReactNode, string?][] = [
    ["txid", <span key="t" className={b.brk}>{cb.txid ?? stored.txid ?? "–"} {cb.txid && <Copy text={cb.txid} label="the txid" />}</span>,
      cb.txidMatches === false ? "The bytes don't hash to the stored txid" : cb.txidMatches ? "Hashed from the bytes; equals the stored txid" : undefined],
    ...(cb.segwit ? [["wtxid", <span key="w" className={`${b.brk} ${h.dim}`}>{ZERO}</span>, "A coinbase's wtxid is all zeros by definition (BIP141)"] as [string, React.ReactNode, string]] : []),
    ["size", `${fmt(cb.size)} B · ${fmt(cb.vsize)} vB · ${fmt(cb.weight)} WU`, cb.segwit ? `${fmt(cb.strippedSize)} B without the witness. ${WITNESS_HINT}` : "No witness"],
    ["version", cb.version !== null ? `${cb.version} (0x${hex8(cb.version)})` : "–"],
    ["locktime", cb.locktime !== null ? locktimeText(cb.locktime) : "–"],
    ["segwit marker, flag", cb.segwit ? "00 01" : "none (no witness)", cb.segwit ? WITNESS_HINT : "No witness commitment output, so the coinbase carries no witness"],
    ["witness reserved value", cb.segwit ? "32 bytes, not stored" : "–", cb.segwit ? WITNESS_HINT : undefined],
    ["input", cb.nullPrevout ? `null prevout (${ZERO.slice(0, 8)}…:ffffffff)` : "not a null prevout", "A coinbase spends nothing: its one input's prevout is all zeros, index ffffffff"],
    ["sequence", cb.sequence !== null ? `0x${hex8(cb.sequence)}${cb.sequence === 0xffffffff ? " (final)" : ""}` : "–"],
    ["scriptSig", sig ? `${fmt(sig.end - sig.start)} bytes${sig.height !== null ? ` · height ${fmt(sig.height)}${sig.height !== height ? " (not this height)" : ""}` : " · no BIP34 height"}` : "–"],
    ["extranonce", cb.layout
      ? `bytes ${cb.layout.start}–${cb.layout.start + cb.layout.en1 + cb.layout.en2} · extranonce1 ${cb.layout.en1} B + extranonce2 ${cb.layout.en2} B`
      : "position not known",
      cb.layout ? (cb.layout.exact ? `From ${cb.layout.pool}'s template at this height: its coinbase1 and coinbase2 frame this coinbase byte for byte (observed)`
        : `From the layout of ${cb.layout.pool}'s template at this height, whose transactions match the block (inferred: same lengths, other bytes differ)`)
        : "No template at this height has this coinbase's layout, so the extranonce bytes can't be told from the rest"],
    ["merge mining", cb.mergeMining || "none"],
  ];
  const aux = cb.auxpow;

  return (
    <div className={b.cb}>
      <div className={`${b.kv} ${b.cbFacts}`}>
        {facts.map(([k, v, t]) => <div key={k} className={b.kvr} title={t}><span>{k}</span><span>{v}</span></div>)}
        {aux && (
          <div className={b.kvr} title="The merge-mining commitment in the scriptSig (magic fabe6d6d): which chains it commits to isn't in the coinbase; the slots are where each known chain would sit if it is in the tree">
            <span>AuxPoW</span>
            <span className={b.brk}>
              root {aux.root}{aux.merkleSize !== undefined ? ` · tree size ${aux.merkleSize}` : ""}{aux.nonce !== undefined ? ` · nonce ${aux.nonce}` : ""}
              {aux.knownSlots.length > 0 && <><br /><span className={h.dim}>slots if present: {aux.knownSlots.map(k => `${k.name} ${k.slot}`).join(", ")}</span></>}
              {aux.problems.length > 0 && <><br /><span className={h.dim}>{aux.problems.join("; ")}</span></>}
            </span>
          </div>
        )}
      </div>

      <div className={b.cbSub}>scriptSig</div>
      <ScriptMap hex={cb.hex} parsed={cb.parsed} segments={cb.segments} ntimeSec={ntime} mined />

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
        <div className={b.sums}>
          <div><span>total</span><span className={b.num}>{btc8(cb.totalSats)}</span></div>
          <div title="The block subsidy at this height: 50 BTC halved every 210,000 blocks"><span>subsidy at {fmt(height)}</span><span className={b.num}>{btc8(cb.subsidySats)}</span></div>
          <div title="Total output minus the subsidy: the fees the coinbase claims (a coinbase may claim less than the block's fees, never more)">
            <span>fees the coinbase claims</span><span className={b.num}>{btc8(cb.feesSats)}</span>
          </div>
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
          {list.length > 1 && <p className={`${h.note} ${b.mono}`} title={x.hash}>block …{x.hash.slice(-12)}{x.hash === activeHash ? "" : " (not on our best chain)"}</p>}
          {x.coinbase ? <One stored={x} height={height} rows={rows} match={matches?.find(m => m.hash === x.hash)} ntime={x.hash === activeHash ? ntime : undefined} />
            : <p className={h.note}>This block&apos;s coinbase isn&apos;t stored yet.</p>}
        </div>
      ))}
    </section>
  );
}
