"use client";

import React, { useEffect, useState } from "react";
import { useStreamStatus } from "@/lib/DataStreamContext";
import { connectionState, type ConnectionState as State } from "@/lib/connectionState";
import { InfoTip } from "@/components/TouchTooltip";

// Liveness, implied (#438): a dot in the top bar instead of a "Live" title. Green while templates stream in (steady:
// an endless pulse costs every page main-thread CPU), grey while paused, blinking amber while the stream reconnects.
// The words are on hover and for screen readers.


/** Before the first connection: how long a page may take to connect before the dot says it's trying again. */
const CONNECT_GRACE_MS = 5_000;

const WORDS: Record<State, string> = {
  live: "Live: templates arrive as pools send them",
  paused: "Paused: new templates are not shown until you resume",
  reconnecting: "Reconnecting to the live stream",
  connecting: "Connecting to the live stream",
};

const COLOR: Record<State, string> = {
  live: "bg-sw-ok",
  paused: "bg-sw-dim",
  reconnecting: "bg-sw-warn",
  connecting: "bg-sw-dim opacity-60",
};

export function ConnectionDot() {
  const { isConnected, paused } = useStreamStatus();
  // A page load starts disconnected: say "connecting" (grey), not "reconnecting" (amber), for the first seconds
  const [everConnected, setEverConnected] = useState(false);
  const [graceOver, setGraceOver] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (isConnected) setEverConnected(true);
  }, [isConnected]);
  useEffect(() => {
    const t = setTimeout(() => setGraceOver(true), CONNECT_GRACE_MS);
    return () => clearTimeout(t);
  }, []);

  const state = connectionState(isConnected, paused, everConnected, graceOver);
  return (
    <span role="status" className="inline-grid h-[22px] w-[22px] shrink-0 place-items-center">
      <InfoTip text={WORDS[state]} underline={false} className="inline-grid h-[22px] w-[22px] place-items-center">
        <i aria-hidden="true" data-state={state} className={`sw-conn-dot block h-2 w-2 rounded-full ${COLOR[state]}`} />
        <span className="sr-only">{WORDS[state]}</span>
      </InfoTip>
    </span>
  );
}
