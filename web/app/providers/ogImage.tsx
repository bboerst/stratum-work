import { BG, FG, FG50, FG60, FG70, Frame, respond } from "../forks/ogImage";
import { loadProviders } from "@/lib/providersSummary";
import { resolveEpochCached } from "@/lib/providersShare";
import { defaultEpoch, epochColumns, lastFullEpoch, poolColours, providersCard, type ProvidersCard } from "@/lib/providersPage";

/**
 * The Template providers link-preview card (opengraph-image / twitter-image of /providers and /providers/<height>), in
 * the Forks card's frame, dark theme and monospace font (app/forks/ogImage.tsx): one difficulty epoch's column as a
 * bar, and its template providers with their block share and the feeds each serves (lib/providersPage.ts
 * providersCard). /providers draws the epoch the page opens on (defaultEpoch). It reads the cached summary (lib/providersSummary.ts), so a
 * card costs one render. Never a payout address or script: providers are named by pools and feeds only.
 */

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const UNPLACED = "#313131";                    // the blocks strip's tile: blocks on no feed of ours, or unidentified
const W = 1200 - 2 * 56;

function EpochCard({ m }: { m: ProvidersCard }) {
  return (
    <Frame section="Template providers">
      <div style={{ display: "flex", alignItems: "baseline", marginTop: 14 }}>
        <div style={{ display: "flex", fontSize: 44, fontWeight: 700 }}>Who builds the templates</div>
      </div>
      <div style={{ display: "flex", fontSize: 26, color: FG60, marginTop: 6 }}>
        {m.heights}{m.note ? ` · ${m.note}` : ""}
      </div>
      {/* the epoch's column on its side: a provider's colour is the page's */}
      <div style={{ display: "flex", width: W, height: 26, marginTop: 18 }}>
        {m.bar.map((s, i) => (
          <div key={i} style={{
            display: "flex", height: 26, width: Math.max(2, Math.round(s.share * (W - 3 * (m.bar.length - 1)))),
            marginRight: i < m.bar.length - 1 ? 3 : 0, borderRadius: 3,
            // a pool whose templates we didn't collect: outlined in its colour, as on the page
            ...(s.kind === "uncollected" ? { background: `${s.colour}2e`, border: `3px solid ${s.colour}` }
              : { background: s.kind === "unplaced" ? UNPLACED : s.colour }),
          }} />
        ))}
      </div>
      <div style={{ display: "flex", fontSize: 20, color: FG50, marginTop: 16, marginBottom: 2 }}>
        <div style={{ display: "flex", width: 306 }}>template provider</div>
        <div style={{ display: "flex", width: 104, justifyContent: "flex-end" }}>blocks</div>
        <div style={{ display: "flex", marginLeft: 34 }}>feeds it serves</div>
      </div>
      {m.rows.map((r, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", fontSize: 25, height: 36 }}>
          <div style={{ display: "flex", width: 20, height: 20, borderRadius: 4, background: r.colour, marginRight: 16 }} />
          <div style={{ display: "flex", width: 270, color: FG }}>{r.name}</div>
          <div style={{ display: "flex", width: 104, justifyContent: "flex-end", fontWeight: 700 }}>{r.share}</div>
          <div style={{ display: "flex", marginLeft: 34, color: FG70 }}>{r.feeds}</div>
        </div>
      ))}
      <div style={{ display: "flex", flex: 1 }} />
      {m.rest && <div style={{ display: "flex", fontSize: 21, color: FG50 }}>{m.rest}</div>}
    </Frame>
  );
}

/** With nothing to draw (historical data off, nothing counted, a failed read): the page's name and what it shows. */
function PlainCard() {
  return (
    <Frame section="Template providers">
      <div style={{ display: "flex", fontSize: 68, fontWeight: 700, marginTop: 18 }}>Who builds the templates</div>
      <div style={{ display: "flex", fontSize: 30, color: FG60, marginTop: 12, lineHeight: 1.35, background: BG }}>
        Blocks per template provider by difficulty epoch, and the feeds each one serves
      </div>
    </Frame>
  );
}

/** /providers: the epoch the page opens on (the current one once it has a day's blocks, else the last full one). */
export async function providersImage() {
  const data = await loadProviders();
  const cols = data ? epochColumns(data) : [];
  const column = defaultEpoch(cols);
  return respond(column ? <EpochCard m={providersCard(column, column === lastFullEpoch(cols), poolColours(data!.legend))} /> : <PlainCard />);
}

/** /providers/<height>: that height's epoch. */
export async function epochImage(segment: string) {
  const r = await resolveEpochCached(segment);
  return respond(r.status === "found" ? <EpochCard m={providersCard(r.column, r.lastFull, r.colours)} /> : <PlainCard />);
}
