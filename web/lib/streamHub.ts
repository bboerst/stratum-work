/**
 * One RabbitMQ consumer per web process, shared by every live-stream viewer (/api/stream).
 *
 * Before, each viewer opened its own AMQP connection, channel and queue, so RabbitMQ's memory and connection count
 * grew with the number of people watching. Now a process holds one connection and one exclusive, server-named queue
 * bound to every exchange, and fans each message out to its viewers in memory. RabbitMQ's cost follows the number of
 * web pods, not viewers.
 *
 * Work that is the same for every viewer happens once here: masking extranonce1 (#105), parsing, dropping excluded
 * pools, the one-stream-per-pool decision (lib/streamDedup.ts), and which hidden templates are a connection's distinct
 * work, for viewers of `?connections=all` (lib/streamConnections.ts, delivered through `onConnection` only). The dedup is shared so a viewer who connects later
 * already knows which of a pool's connections is the active one, instead of showing another connection's templates
 * first and switching (which the timing chart can't compare across). Per-viewer state (the throttle) stays in the
 * route.
 *
 * Lifecycle:
 *   - The connection opens with the first viewer; concurrent first viewers share the one attempt.
 *   - When the last viewer leaves, it stays open for LINGER_MS (a page reload doesn't reconnect, and the next viewer
 *     gets a replay), then closes.
 *   - If the connection, channel or consumer goes away, every viewer's stream is ended, so browsers reconnect
 *     (EventSource / useDataStream) and the next viewer opens a new connection.
 */
import type { Channel, ConsumeMessage } from 'amqplib';
import { maskStreamMessage } from './connectionMask';
import { isPoolBlacklisted } from './poolBlacklist';
import { StreamTemplateDedup } from './streamDedup';
import { judgeArrival, StreamConnections } from './streamConnections';
import { ConnectionRanks } from './connectionRanks';
import { StreamDivergence, type PoolDivergenceMessage } from './streamDivergence';
import { createRabbitmqChannel, RABBITMQ_EXCHANGES, type RabbitMQConnection } from './rabbitmq';

export const LINGER_MS = 10 * 60_000;

/**
 * Replay (the timing chart's seam, lib/templateBuffer.ts): a new viewer first gets the templates this consumer accepted
 * in the last REPLAY_MS, plus each pool's newest one before that, then the live stream from the same consumer. That
 * stretch and the live templates after it are one continuous observation, and it reaches back past what the history
 * read already has (a template is in it at most about 7 s after it arrived, measured), so the history and the stream
 * overlap at page load and the first live templates are compared instead of shown as gaps. At most
 * REPLAY_MAX_PER_POOL per pool, dropped from the oldest end (the stretch stays contiguous, it only reaches back less).
 * The consumer only knows what it saw: the tail is cleared whenever it (re)starts or stops.
 */
export const REPLAY_MS = 20_000;
/**
 * The newest template before REPLAY_MS is replayed only if it is at most this old. Covers ~3 blocks (matching the
 * browser buffer's 3-height window) so quiet pools still anchor across page load, short reconnects, and Connections
 * toggles without triggering gap backfills (#358). One anchor per pool is ~1 KB.
 */
export const REPLAY_ANCHOR_MS = 30 * 60_000;
/** Covers 10 s at the 5/s pool throttle cap, past the 5 s pre-fill cache + DB lag. */
export const REPLAY_MAX_PER_POOL = 50;

/** A message as every viewer gets it: masked; `parsed` is its JSON (undefined if it isn't JSON: forwarded as is). */
export interface HubMessage {
  data: string;
  parsed?: Record<string, unknown>;
  /** A template another of the pool's connections is already streaming, or an exact copy: viewers skip it. */
  skip?: boolean;
}

/** A `?connections=all` message (lib/streamConnections.ts), as one JSON text with the connection's letter. */
export interface ConnectionMessage {
  pool: string;
  connection: string;
  data: string;
}

/** A `(pool_name, site, replica) -> connection` mapping emitted on `?connections=all` (#357). */
export interface ConnectionLetterEntry {
  pool_name: string;
  site: string;
  replica: string;
  connection: string;
}

/** How often the hub judges held templates (lib/streamConnections.ts). */
export const CONNECTIONS_TICK_MS = 250;

export interface Viewer {
  onMessage(m: HubMessage): void;
  /** `?connections=all` messages; viewers without it never see them. */
  onConnection?(m: ConnectionMessage): void;
  /** `?connections=all` (#357): newly resolved letters for shown connections after a ranking refresh. */
  onLetters?(letters: ConnectionLetterEntry[]): void;
  /** `?connections=summary` (#356): lightweight per-pool divergence updates; viewers without it never see them. */
  onDivergence?(m: PoolDivergenceMessage): void;
  /** `?connections=summary` (#356): current non-empty divergence summaries on subscribe, right after onReplay. */
  onDivergenceSnapshot?(ms: PoolDivergenceMessage[]): void;
  /** The recent templates (Replay above), oldest first: called once, before any onMessage. */
  onReplay?(ms: HubMessage[]): void;
  /** The shared connection is gone; the viewer's stream should end. */
  onEnd(): void;
}

interface Live {
  conn: RabbitMQConnection;
  channel: Channel;
  consumerTag?: string;
  closing: boolean;
}

/** Masks, parses and filters one raw message. Null: drop it for everyone. */
export function prepare(raw: string): HubMessage | null {
  // Mask per-connection identifiers before anything else. An unparseable message that mentions extranonce1 is dropped.
  const data = maskStreamMessage(raw);
  if (data === null) return null;
  let parsed: Record<string, unknown> | undefined;
  try {
    const p = JSON.parse(data);
    if (p !== null && typeof p === 'object' && !Array.isArray(p)) parsed = p;
  } catch {
    // Not JSON: forwarded unfiltered (fail-open), as before.
  }
  if (typeof parsed?.pool_name === 'string' && isPoolBlacklisted(parsed.pool_name)) return null;
  return { data, parsed };
}

export class StreamHub {
  private readonly viewers = new Set<Viewer>();
  private live: Live | null = null;
  private starting: Promise<Live> | null = null;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;
  /** One stream per pool, for every viewer (kept across reconnects: its state ages out by itself). */
  private readonly dedup = new StreamTemplateDedup();
  /** Other connections' distinct work (?connections=all); cleared with the tail, its judging needs a full window. */
  private readonly connections = new StreamConnections();
  /** Lightweight per-pool divergence summaries (?connections=summary, #356); cleared with the tail. */
  private readonly divergence = new StreamDivergence();
  /** Latest forwarded (shown) source per pool, for pushing shown connection letters (#357). */
  private readonly shownSourceByPool = new Map<string, { site: string; replica: string }>();
  private readonly ranks: ConnectionRanks;
  /** Judges on a timer only while a viewer wants connection or divergence messages; otherwise as messages arrive. */
  private connectionsTimer: ReturnType<typeof setInterval> | null = null;
  private connectionViewers = 0;
  private divergenceViewers = 0;
  private judgedAt = -Infinity;
  /** Connection events dropped because the connection's letter wasn't known (tests, logs). */
  unlabelled = 0;
  /** Templates dropped because their source is a kind 'vpn' one (tests, logs). */
  droppedVpn = 0;
  /** Per pool, the templates the current consumer accepted recently, oldest first (Replay above). */
  private readonly tail = new Map<string, { at: number; seq: number; m: HubMessage }[]>();
  private seq = 0;
  /** Connections opened so far (tests, logs). */
  connects = 0;

  constructor(private readonly lingerMs = LINGER_MS, ranks?: ConnectionRanks) {
    this.ranks = ranks ?? new ConnectionRanks();
    this.ranks.onRefresh(() => this.notifyShownLetters());
  }

  /** Known ranked letter for a non-excluded source, or null while unknown (#357). */
  connectionLetter(pool: string, site: string, replica: string, now: number = Date.now()): string | null {
    if (isPoolBlacklisted(pool)) return null;
    return this.ranks.letter(pool, site, replica, now);
  }

  /** Latest forwarded `(site, replica)` for a non-excluded pool, if any (#357). */
  shownSource(pool: string): { site: string; replica: string } | null {
    if (isPoolBlacklisted(pool)) return null;
    return this.shownSourceByPool.get(pool) ?? null;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  /**
   * Adds a viewer once the shared consumer is running (rejects if it can't be started). Returns its unsubscribe.
   */
  async subscribe(viewer: Viewer): Promise<() => void> {
    this.cancelLinger();
    await this.ensureLive();
    // The snapshot and the add happen together, so the viewer gets every message exactly once: replayed or live.
    const now = Date.now();
    const replay = this.replay(now);
    const divergenceSnapshot = viewer.onDivergenceSnapshot
      ? this.divergence.snapshot(now).filter(m => !isPoolBlacklisted(m.pool_name))
      : [];
    const hadTimerViewers = this.connectionViewers + this.divergenceViewers > 0;
    this.viewers.add(viewer);
    if (viewer.onConnection) this.connectionViewers += 1;
    if (viewer.onDivergence) this.divergenceViewers += 1;
    if (!hadTimerViewers && this.connectionViewers + this.divergenceViewers > 0) this.armConnectionsTimer();
    if (viewer.onReplay) {
      try {
        viewer.onReplay(replay);
      } catch (err) {
        console.error('Live stream: viewer replay error:', err);
      }
    }
    if (viewer.onDivergenceSnapshot && divergenceSnapshot.length > 0) {
      try {
        viewer.onDivergenceSnapshot(divergenceSnapshot);
      } catch (err) {
        console.error('Live stream: viewer divergence snapshot error:', err);
      }
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (this.viewers.delete(viewer)) {
        if (viewer.onConnection) this.connectionViewers -= 1;
        if (viewer.onDivergence) this.divergenceViewers -= 1;
        if (this.connectionViewers + this.divergenceViewers === 0) this.disarmConnectionsTimer();
      }
      if (this.viewers.size === 0) this.scheduleLinger();
    };
  }

  private async ensureLive(): Promise<Live> {
    if (this.live && !this.live.closing) return this.live;
    if (!this.starting) {
      this.starting = this.start().finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  /** The recent templates of every pool, in the order the consumer received them. */
  private replay(now: number): HubMessage[] {
    const out: { at: number; seq: number; m: HubMessage }[] = [];
    for (const [pool, list] of this.tail) {
      this.prune(list, now);
      if (list.length === 0) this.tail.delete(pool);
      else out.push(...list);
    }
    return out.sort((a, b) => a.seq - b.seq).map(e => e.m);
  }

  /** Keeps the last REPLAY_MS, plus the newest entry before it if not older than REPLAY_ANCHOR_MS, capped. */
  private prune(list: { at: number }[], now: number): void {
    while (list.length > 1 && list[1].at < now - REPLAY_MS) list.shift();
    if (list.length > 0 && list[0].at < now - REPLAY_ANCHOR_MS) list.shift();
    while (list.length > REPLAY_MAX_PER_POOL) list.shift();
  }

  private remember(pool: string, m: HubMessage): void {
    const now = Date.now();
    let list = this.tail.get(pool);
    if (!list) this.tail.set(pool, (list = []));
    list.push({ at: now, seq: this.seq++, m });
    this.prune(list, now);
  }

  private async start(): Promise<Live> {
    this.tail.clear();
    // The close callback can't see `live` before createRabbitmqChannel returns; it is set right after.
    const ref: { live?: Live } = {};
    const conn = await createRabbitmqChannel(() => { if (ref.live) this.lost(ref.live, 'connection closed'); });
    this.connects += 1;
    const live: Live = { conn, channel: conn.channel, closing: false };
    ref.live = live;
    try {
      const { channel } = live;
      // Exclusive and auto-delete: the queue lives exactly as long as this connection.
      const qok = await channel.assertQueue('', { exclusive: true, autoDelete: true, arguments: { 'x-expires': 60000 } });
      for (const exchange of RABBITMQ_EXCHANGES) await channel.bindQueue(qok.queue, exchange, '');
      // The judging's first window starts when the consumer does (the connect above can take a while, with retries).
      this.connections.reset(Date.now());
      // noAck: a live view of a transient queue, nothing to redeliver; and one consumer must not wait on an ack
      // round trip per message.
      const consumer = await channel.consume(qok.queue, (msg: ConsumeMessage | null) => this.onRaw(live, msg), { noAck: true });
      live.consumerTag = consumer.consumerTag;
    } catch (err) {
      live.closing = true;
      await live.conn.connection.close().catch(() => {});
      throw err;
    }
    this.live = live;
    this.startConnections();
    console.log('Live stream: shared RabbitMQ consumer started');
    return live;
  }

  private onRaw(live: Live, msg: ConsumeMessage | null): void {
    if (live.closing) return;
    if (msg === null) {
      // The broker cancelled the consumer (queue deleted, node down).
      this.lost(live, 'consumer cancelled');
      return;
    }
    let m: HubMessage | null;
    try {
      m = prepare(msg.content.toString());
    } catch (err) {
      console.error('Live stream: error preparing message:', err);
      return;
    }
    if (m === null) return;
    // Only templates (published without a `type`); blocks and other events pass as before.
    if (m.parsed && typeof m.parsed.pool_name === 'string' && m.parsed.type === undefined) {
      const now = Date.now();
      // a kind 'vpn' source's template is never a pool's timed stream (lib/connectionRanks.ts isVpn): dropped
      const { site, replica } = m.parsed;
      if (typeof site === 'string' && typeof replica === 'string' && this.ranks.isVpn(m.parsed.pool_name, site, replica, now)) {
        this.droppedVpn += 1;
        return;
      }
      if (judgeArrival(this.dedup, this.connections, m.parsed, m.data, now)) m.skip = true;
      if (!m.skip) {
        const poolName = m.parsed.pool_name;
        this.remember(poolName, m);
        if (typeof site === 'string' && typeof replica === 'string') {
          this.rememberShownSource(poolName, site, replica);
        }
        const height = m.parsed.height;
        const prevHash = m.parsed.prev_hash;
        const branches = m.parsed.merkle_branches;
        if (typeof height === 'number' && Number.isFinite(height) && typeof prevHash === 'string'
          && Array.isArray(branches) && branches.every((b): b is string => typeof b === 'string')) {
          const divMsg = this.divergence.recordShown(poolName, { height, prev_hash: prevHash, merkle_branches: branches });
          if (divMsg) this.emitDivergence(divMsg);
        }
      }
      if (now - this.judgedAt >= CONNECTIONS_TICK_MS) this.judgeConnections(now);
    }
    for (const v of this.viewers) {
      try {
        v.onMessage(m);
      } catch (err) {
        console.error('Live stream: viewer error:', err);
      }
    }
  }

  /** The consumer is running (its templates' judging started with the reset in start()): load the letters. */
  private startConnections(): void {
    void this.ranks.refresh();
  }

  private stopConnections(): void {
    this.connections.reset(Date.now());
    this.divergence.reset();
    this.shownSourceByPool.clear();
  }

  private rememberShownSource(pool: string, site: string, replica: string): void {
    this.shownSourceByPool.delete(pool);
    if (this.shownSourceByPool.size >= 256) {
      const oldest = this.shownSourceByPool.keys().next().value;
      if (oldest !== undefined) this.shownSourceByPool.delete(oldest);
    }
    this.shownSourceByPool.set(pool, { site, replica });
  }

  private notifyShownLetters(): void {
    if (this.connectionViewers === 0 || this.shownSourceByPool.size === 0) return;
    const now = Date.now();
    const entries: ConnectionLetterEntry[] = [];
    for (const [pool, { site, replica }] of this.shownSourceByPool) {
      if (isPoolBlacklisted(pool)) continue;
      const connection = this.ranks.letter(pool, site, replica, now);
      if (connection !== null) entries.push({ pool_name: pool, site, replica, connection });
    }
    if (entries.length === 0) return;
    for (const v of this.viewers) {
      if (!v.onLetters) continue;
      try {
        v.onLetters(entries);
      } catch (err) {
        console.error('Live stream: viewer letters error:', err);
      }
    }
  }

  private emitDivergence(m: PoolDivergenceMessage): void {
    if (this.divergenceViewers === 0 || isPoolBlacklisted(m.pool_name)) return;
    for (const v of this.viewers) {
      if (!v.onDivergence) continue;
      try {
        v.onDivergence(m);
      } catch (err) {
        console.error('Live stream: viewer divergence error:', err);
      }
    }
  }

  private armConnectionsTimer(): void {
    this.disarmConnectionsTimer();
    this.connectionsTimer = setInterval(() => this.judgeConnections(Date.now()), CONNECTIONS_TICK_MS);
    this.connectionsTimer.unref?.();
  }

  private disarmConnectionsTimer(): void {
    if (this.connectionsTimer) clearInterval(this.connectionsTimer);
    this.connectionsTimer = null;
  }

  /** Sends the judged connection events and lightweight divergence updates to viewers that asked for them. */
  private judgeConnections(now: number): void {
    this.judgedAt = now;
    const events = this.connections.tick(now);
    for (const e of events) {
      if (isPoolBlacklisted(e.pool)) continue;
      const connection = this.ranks.letter(e.pool, e.site, e.replica, now);
      if (connection === null) {
        if (this.connectionViewers > 0 || this.divergenceViewers > 0) this.unlabelled += 1;
        continue;
      }
      const divMsg = e.kind === 'template'
        ? this.divergence.applyEvent(e.pool, connection, {
            kind: 'template',
            height: e.height,
            prev_hash: e.prevHash ?? '',
            merkle_branches: e.merkleBranches ?? [],
          }, now)
        : this.divergence.applyEvent(e.pool, connection, { kind: 'copy', height: e.height }, now);
      if (divMsg) this.emitDivergence(divMsg);
      if (this.connectionViewers === 0) continue;
      const data = e.kind === 'template'
        ? `{"type":"connection_template","connection":${JSON.stringify(connection)},"data":${e.data}}`
        : JSON.stringify({ type: 'connection_copy', pool_name: e.pool, connection, height: e.height });
      const m: ConnectionMessage = { pool: e.pool, connection, data };
      for (const v of this.viewers) {
        if (!v.onConnection) continue;
        try {
          v.onConnection(m);
        } catch (err) {
          console.error('Live stream: viewer error:', err);
        }
      }
    }
    const pruned = this.divergence.prune(now);
    for (const m of pruned) this.emitDivergence(m);
  }

  /** The connection is gone unexpectedly: end every viewer so their browsers reconnect. */
  private lost(live: Live, why: string): void {
    if (live.closing) return;
    live.closing = true;
    if (this.live === live) this.live = null;
    this.tail.clear();
    this.stopConnections();
    console.error(`Live stream: shared RabbitMQ consumer lost (${why}); ending ${this.viewers.size} viewer stream(s)`);
    const ended = [...this.viewers];
    this.viewers.clear();
    this.connectionViewers = 0;
    this.divergenceViewers = 0;
    this.disarmConnectionsTimer();
    this.cancelLinger();
    for (const v of ended) {
      try {
        v.onEnd();
      } catch {
        // ignore
      }
    }
    void live.conn.connection.close().catch(() => {});
  }

  private scheduleLinger(): void {
    this.cancelLinger();
    this.lingerTimer = setTimeout(() => {
      this.lingerTimer = null;
      if (this.viewers.size === 0) void this.stop();
    }, this.lingerMs);
    this.lingerTimer.unref?.();
  }

  private cancelLinger(): void {
    if (this.lingerTimer) clearTimeout(this.lingerTimer);
    this.lingerTimer = null;
  }

  /** Closes the shared connection (no viewers left). */
  async stop(): Promise<void> {
    const live = this.live;
    if (!live) return;
    live.closing = true;
    this.live = null;
    this.tail.clear();
    this.stopConnections();
    if (live.consumerTag) await live.channel.cancel(live.consumerTag).catch(() => {});
    await live.channel.close().catch(() => {});
    await live.conn.connection.close().catch(() => {});
    console.log('Live stream: shared RabbitMQ consumer stopped (no viewers)');
  }
}

// One hub per process (module state; a fresh module, e.g. in tests, gets a fresh hub).
let hub: StreamHub | null = null;
export function streamHub(): StreamHub {
  if (!hub) hub = new StreamHub();
  return hub;
}
