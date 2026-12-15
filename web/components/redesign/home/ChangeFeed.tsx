"use client";

import React, { memo, useEffect, useState } from "react";
import { ageText, type ChangeEvent } from "@/lib/changeFeed";
import s from "./Home.module.css";

// The slot in front of the chain on the redesign's Home (#478): what changed in each feed's newest template compared
// with its previous one (lib/changeFeed.ts), newest on top, fading out downward. A steady amber dot (no pulse).

const fmt = (n: number) => n.toLocaleString("en-US");
const ROWS = 6;

function ChangeFeed({ height, events }: { height: number | null; events: readonly ChangeEvent[] }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  // rows already there when the page opened don't slide in
  const [first, setFirst] = useState<Set<string> | null>(null);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (first === null && events.length) setFirst(new Set(events.map(e => e.key)));
  }, [events, first]);
  return (
    <div className={s.slot} aria-label="Latest changes in the templates">
      <span className={s.slotHead}>
        <i aria-hidden="true" />
        {height !== null ? `${fmt(height)} · latest changes` : "latest changes"}
      </span>
      <div className={s.roll}>
        {events.slice(0, ROWS).map(e => (
          <div key={e.key} className={`${s.rollRow} ${first && !first.has(e.key) ? s.rollIn : ""}`}
            title={`${e.feed}: ${e.labels.map(l => l.full).join("; ")} (compared with its previous template)`}>
            <span className={s.rollFeed}>{e.feed}</span>
            <span className={s.rollWhat}>{e.labels.map((l, i) => <React.Fragment key={l.short}>{i > 0 && ", "}<b>{l.short}</b></React.Fragment>)}</span>
            <span className={s.rollAge}>{ageText(e.at, now)}</span>
          </div>
        ))}
        {events.length === 0 && <div className={s.rollEmpty}>waiting for templates</div>}
      </div>
    </div>
  );
}

export default memo(ChangeFeed);
