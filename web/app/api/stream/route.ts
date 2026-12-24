import { NextRequest } from 'next/server';
import { PoolStreamThrottle, poolThrottleFromEnv } from '../../../lib/streamThrottle';
import {
  streamHub,
  type ConnectionLetterEntry,
  type ConnectionMessage,
  type HubMessage,
} from '../../../lib/streamHub';
import type { PoolDivergenceMessage } from '../../../lib/streamDivergence';
import { HEARTBEAT, HEARTBEAT_MS } from '../../../lib/streamHeartbeat';
import { streamModeFromParam, webMetrics } from '../../../lib/webMetrics';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// The live stream. Every viewer in this process shares one RabbitMQ consumer (lib/streamHub.ts), which masks, parses
// and drops excluded pools once, and decides one stream per pool (shared, so a new viewer starts on the active
// connection); each viewer keeps its own throttle here.
//
// `?connections=all` (#321, #357): the same messages, plus other connections' distinct work, the notices that it ended
// (decided in the hub, lib/streamConnections.ts) and `connection_letters` for shown connections so the table never
// depends on pre-fill for a pool's connection chip.
//
// `?connections=summary` (#356): the same default messages, plus tiny change-only `connection_divergence` summaries
// whenever another connection of a pool is on distinct work, avoiding the ~45% full-template overhead of `all`.
//
// Any other value, or none, is the default stream (byte-pinned for third-party consumers).
export async function GET(request: NextRequest) {
  const mode = streamModeFromParam(request.nextUrl.searchParams.get('connections'));
  const allConnections = mode === 'all';
  const summaryConnections = mode === 'summary';
  const encoder = new TextEncoder();
  let closed = false;
  // Ends this viewer's stream: set in start(), also run by cancel().
  let end = () => { closed = true; };

  const stream = new ReadableStream({
    async start(controller) {
      if (request.signal.aborted) {
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
        return;
      }

      const hub = streamHub();
      // Per-pool rate limit for templates (#105): a pool flooding templates can't freeze the browser. Normal traffic
      // passes untouched; held templates are flushed by this timer, newest first, with a burst marker.
      const throttle = new PoolStreamThrottle(poolThrottleFromEnv());
      // Other connections' messages (?connections=all): their own instance, keyed per pool + connection, so they
      // neither use up the pool's rate nor trip its burst marker.
      const connectionThrottle = allConnections ? new PoolStreamThrottle(poolThrottleFromEnv()) : null;
      // Shown-connection letters already sent to this `?connections=all` viewer (#357): (pool, site, replica) -> letter.
      const sentLetters = allConnections ? new Map<string, string>() : null;
      let throttleTimer: ReturnType<typeof setInterval> | undefined;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined = undefined;
      let unsubscribe: (() => void) | undefined;
      const closeMetric = webMetrics().openStream(mode);

      const send = (data: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${data}\n\n`));
        } catch (err) {
          console.error('Error enqueueing data:', err);
          close();
        }
      };

      const emitLetters = (entries: ConnectionLetterEntry[]) => {
        if (!sentLetters || entries.length === 0) return;
        const fresh: ConnectionLetterEntry[] = [];
        for (const e of entries) {
          const k = `${e.pool_name}\0${e.site}\0${e.replica}`;
          if (sentLetters.get(k) === e.connection) continue;
          if (sentLetters.size >= 1024) {
            const oldest = sentLetters.keys().next().value;
            if (oldest !== undefined) sentLetters.delete(oldest);
          }
          sentLetters.set(k, e.connection);
          fresh.push(e);
        }
        if (fresh.length > 0) send(JSON.stringify({ type: 'connection_letters', letters: fresh }));
      };

      const ensureShownLetter = (pool: string, site: unknown, replica: unknown, now: number) => {
        if (!sentLetters || typeof site !== 'string' || typeof replica !== 'string') return;
        const connection = hub.connectionLetter(pool, site, replica, now);
        if (connection !== null) emitLetters([{ pool_name: pool, site, replica, connection }]);
      };

      const close = () => {
        if (closed) return;
        closed = true;
        request.signal.removeEventListener('abort', close);
        if (throttleTimer) clearInterval(throttleTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        try {
          unsubscribe?.();
        } finally {
          closeMetric();
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      };

      const onMessage = (m: HubMessage) => {
        const parsed = m.parsed;
        // Only templates (both collectors publish them without a `type`); blocks and other events pass as before.
        if (parsed && typeof parsed.pool_name === 'string' && parsed.type === undefined) {
          // Another collector's stream or a copy (decided once in the hub), before the throttle so it doesn't use up
          // the pool's rate.
          if (m.skip) return;
          const now = Date.now();
          if (allConnections) ensureShownLetter(parsed.pool_name, parsed.site, parsed.replica, now);
          for (const out of throttle.offer(parsed.pool_name, m.data, now)) send(out);
        } else {
          send(m.data);
        }
      };

      const onConnection = (m: ConnectionMessage) => {
        const now = Date.now();
        const shown = hub.shownSource(m.pool);
        if (shown) ensureShownLetter(m.pool, shown.site, shown.replica, now);
        for (const out of connectionThrottle!.offer(m.pool, m.data, now, m.connection)) send(out);
      };

      const onDivergence = (m: PoolDivergenceMessage) => {
        send(JSON.stringify(m));
      };

      const onDivergenceSnapshot = (ms: PoolDivergenceMessage[]) => {
        for (const m of ms) send(JSON.stringify(m));
      };

      end = close;
      request.signal.addEventListener('abort', close);

      try {
        // The recent templates first, as their own type: they feed the timing chart's buffer only (lib/useDataStream.ts),
        // and older pages ignore types they don't know. Not throttled: the hub caps them per pool.
        const onReplay = (ms: HubMessage[]) => {
          const replayLetters: ConnectionLetterEntry[] = [];
          const now = Date.now();
          for (const m of ms) {
            send(`{"type":"replay","data":${m.data}}`);
            if (allConnections && m.parsed && typeof m.parsed.pool_name === 'string'
              && typeof m.parsed.site === 'string' && typeof m.parsed.replica === 'string') {
              const connection = hub.connectionLetter(m.parsed.pool_name, m.parsed.site, m.parsed.replica, now);
              if (connection !== null) {
                replayLetters.push({
                  pool_name: m.parsed.pool_name,
                  site: m.parsed.site,
                  replica: m.parsed.replica,
                  connection,
                });
              }
            }
          }
          if (allConnections && replayLetters.length > 0) emitLetters(replayLetters);
        };
        unsubscribe = await hub.subscribe(
          allConnections
            ? { onMessage, onReplay, onConnection, onLetters: emitLetters, onEnd: close }
            : summaryConnections
              ? { onMessage, onReplay, onDivergence, onDivergenceSnapshot, onEnd: close }
              : { onMessage, onReplay, onEnd: close });
      } catch (err) {
        console.error('Error setting up stream:', err);
        close();
        return;
      }
      if (closed || request.signal.aborted) {
        close();
        unsubscribe();
        return;
      }
      if (throttle.enabled) {
        throttleTimer = setInterval(() => {
          const now = Date.now();
          for (const out of throttle.tick(now)) send(out);
          if (connectionThrottle) for (const out of connectionThrottle.tick(now)) send(out);
        }, 200);
      }
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(HEARTBEAT));
        } catch {
          close();
        }
      }, HEARTBEAT_MS);
      // Confirms the connection; the viewer is subscribed by now.
      send('{"type":"connection","status":"connected"}');
    },
    cancel() {
      // The client went away (also signalled by request.signal's abort).
      end();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    },
  });
}
