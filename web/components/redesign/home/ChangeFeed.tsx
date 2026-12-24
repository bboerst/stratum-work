"use client";

import React, { memo } from "react";
import type { ChangeEvent } from "@/lib/changeFeed";
import { formatUpdatedAge, formatUpdatedTitle, isQuietFeed, latestTimestampMs } from "@/lib/relativeAge";
import { useNow } from "@/lib/useNow";
import { tipAttrs } from "@/lib/touchTooltip";
import s from "./Home.module.css";

// The slot in front of the chain on the redesign's Home (#478): what changed in each feed's newest template compared
// with its previous one (lib/changeFeed.ts), newest on top, fading out downward. A steady amber dot (no pulse), plus
// the time since any visible feed last sent a template (#324).

const fmt = (n: number) => n.toLocaleString("en-US");
const ROWS = 6;

function ChangeFeed({ height, events, latestAt }: { height: number | null; events: readonly ChangeEvent[]; latestAt?: number | null }) {
  const newest = latestTimestampMs([latestAt, events[0]?.at]);
  const now = useNow(1000, newest !== null);
  const quiet = isQuietFeed(newest, now);
  const updatedTitle = formatUpdatedTitle(newest, now);
  return (
    <div className={s.slot} aria-label="Latest changes in the templates">
      <span className={s.slotHead}>
        <i className={quiet ? s.slotDotQuiet : undefined} aria-hidden="true" />
        <span className={s.slotTitle}>{height !== null ? `${fmt(height)} · latest changes` : "latest changes"}</span>
        {newest !== null && (
          <span className={`${s.slotAge} ${quiet ? s.ageQuiet : ""}`} {...tipAttrs(updatedTitle)} aria-label={updatedTitle}>
            {formatUpdatedAge(newest, now)}
          </span>
        )}
      </span>
      <div className={s.roll}>
        {events.slice(0, ROWS).map(e => (
          <div key={e.key} className={s.rollRow}
            {...tipAttrs(`${e.feed}: ${e.labels.map(l => l.full).join("; ")} (compared with its previous template)`)}>
            <span className={s.rollFeed}>{e.feed}</span>
            <span className={s.rollWhat}>{e.labels.map((l, i) => <React.Fragment key={l.short}>{i > 0 && ", "}<b>{l.short}</b></React.Fragment>)}</span>
            <span className={s.rollAge}>{formatUpdatedAge(e.at, now)}</span>
          </div>
        ))}
        {events.length === 0 && <div className={s.rollEmpty}>waiting for templates</div>}
      </div>
    </div>
  );
}

export default memo(ChangeFeed);
