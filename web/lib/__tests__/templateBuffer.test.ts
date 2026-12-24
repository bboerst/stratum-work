import { describe, expect, it } from 'vitest';
import {
  TemplateBuffer, chartWindow, latestPerPool, templateKey, timestampMicros,
} from '../templateBuffer';
import type { StratumV1Data } from '../types';

const BASE_MS = 1_794_513_910_000; // a realistic receive time (ms since the epoch)

/** Collector-style hex-nanosecond timestamp for BASE_MS + offset, with sub-µs digits (as the stream sends). */
function hexNs(offsetMs: number, subMicroNs = 123): string {
  return ((BigInt(BASE_MS + offsetMs) * BigInt(1_000_000)) + BigInt(subMicroNs)).toString(16);
}

/** The same receive time as Postgres returns it: µs precision, last three ns digits zero. */
function hexNsFromPostgres(offsetMs: number): string {
  return hexNs(offsetMs, 0);
}

function tpl(pool: string, height: number, offsetMs: number, extra: Partial<StratumV1Data> = {}): StratumV1Data {
  return {
    pool_name: pool,
    timestamp: hexNs(offsetMs),
    job_id: `${pool}-${offsetMs}`,
    height,
    prev_hash: '00',
    version: '20000000',
    nbits: '1702c4e4',
    ntime: (0x69d72a00 + offsetMs).toString(16).padStart(8, '0'),
    coinbase1: '',
    coinbase2: '',
    extranonce1: '',
    extranonce2_length: 8,
    clean_jobs: false,
    first_transaction: '',
    fee_rate: '',
    merkle_branches: [],
    ...extra,
  };
}

describe('templateKey', () => {
  it('matches stream and Postgres copies of the same content across different receive times and per-connection fields', () => {
    const live = tpl('A', 100, 5, {
      site: 'site1', replica: 'a', extranonce1: 'aaaa', coinbase1: '01aa', coinbase2: 'ff01',
    });
    const withoutJobId = { ...live, job_id: undefined as unknown as string };
    const fromPostgresSameConn = { ...live, timestamp: hexNsFromPostgres(5) };
    const fromOtherConn = {
      ...live,
      timestamp: hexNsFromPostgres(85),
      received_timestamp: hexNsFromPostgres(95),
      site: 'site2',
      replica: 'b',
      source_id: 42,
      job_id: 'other-job',
      extranonce1: 'bbbb',
      coinbase1: '01bb',
      coinbase2: 'ff02',
    };
    expect(templateKey(live)).toBe(templateKey(withoutJobId));
    expect(templateKey(live)).toBe(templateKey(fromPostgresSameConn));
    expect(templateKey(live)).toBe(templateKey(fromOtherConn));
  });

  it('keeps two templates from one pool in the same microsecond (one socket read) apart', () => {
    const a = tpl('A', 100, 5, { ntime: '69d72a43', coinbase1: '01aa', coinbase2: 'ff01' });
    const b = tpl('A', 100, 5, { ntime: '69d72a44', coinbase1: '01aa', coinbase2: 'ff02' });
    expect(templateKey(a)).not.toBe(templateKey(b));
    const buffer = new TemplateBuffer();
    buffer.setTip(99);
    expect(buffer.add([a, b])).toBe(2);
  });

  it('ignores hex case and 0x/padding on u32 fields (Postgres returns padded lower-case, the stream keeps pool casing)', () => {
    const live = tpl('A', 100, 5, {
      prev_hash: 'AABB',
      merkle_branches: ['CCDD'],
      version: '0x20000000',
      nbits: '1702C4E4',
      ntime: '69D72A43',
    });
    const fromPostgres = {
      ...live,
      timestamp: hexNsFromPostgres(5),
      prev_hash: 'aabb',
      merkle_branches: ['ccdd'],
      version: '20000000',
      nbits: '1702c4e4',
      ntime: '69d72a43',
    };
    expect(templateKey(live)).toBe(templateKey(fromPostgres));
  });

  it('differs by pool and every exact-copy content field (height, prev_hash, merkle_branches, version, nbits, ntime)', () => {
    const base = tpl('A', 100, 5, {
      prev_hash: 'aa', merkle_branches: ['11'], version: '20000000', nbits: '1702c4e4', ntime: '69d72a43',
    });
    expect(templateKey(base)).not.toBe(templateKey({ ...base, pool_name: 'B' }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, height: 101 }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, prev_hash: 'bb' }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, merkle_branches: ['22'] }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, version: '20000004' }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, nbits: '1702c4e5' }));
    expect(templateKey(base)).not.toBe(templateKey({ ...base, ntime: '69d72a44' }));
  });

  it('rejects malformed timestamps and missing pools', () => {
    expect(templateKey({ pool_name: 'A', timestamp: 'not-hex' })).toBeNull();
    expect(templateKey({ pool_name: '', timestamp: hexNs(1) })).toBeNull();
    expect(timestampMicros('0x' + hexNs(1))).toBe(timestampMicros(hexNs(1)));
  });
});

describe('TemplateBuffer merge and de-duplication', () => {
  it('merges overlapping pre-fill and stream data without duplicates, in time order', () => {
    const buffer = new TemplateBuffer();
    buffer.setTip(99);
    // The stream delivers two templates before the pre-fill lands…
    expect(buffer.add([tpl('A', 100, 30), tpl('B', 100, 40)])).toBe(2);
    // …the pre-fill (Postgres timestamps, no job_id) overlaps with one of them and adds older history.
    const prefill = [
      { ...tpl('A', 100, 10), timestamp: hexNsFromPostgres(10) },
      { ...tpl('A', 100, 30), timestamp: hexNsFromPostgres(30), job_id: undefined as unknown as string },
      { ...tpl('B', 100, 20), timestamp: hexNsFromPostgres(20) },
    ];
    expect(buffer.add(prefill)).toBe(2);
    // …then the stream repeats nothing new.
    expect(buffer.add([tpl('B', 100, 40)])).toBe(0);

    const entries = buffer.entries();
    expect(entries.map(e => `${e.data.pool_name}@${e.timeMs - BASE_MS}`)).toEqual(['A@10', 'B@20', 'A@30', 'B@40']);
  });

  it('ignores a pre-filled template the stream delivers too, without a change notification', () => {
    const buffer = new TemplateBuffer();
    buffer.add([tpl('A', 100, 10)]);
    const before = buffer.version;
    expect(buffer.add([tpl('A', 100, 10)])).toBe(0);
    expect(buffer.entries()).toHaveLength(1);
    expect(buffer.version).toBe(before);
  });

  it('bumps the epoch only for out-of-order arrivals, so incremental consumers know to rebuild', () => {
    const buffer = new TemplateBuffer();
    buffer.add([tpl('A', 100, 30)]);
    const epoch = buffer.epoch;
    buffer.add([tpl('A', 100, 40), tpl('B', 100, 5)]); // B is new: not out of order
    expect(buffer.epoch).toBe(epoch);
    buffer.add([tpl('A', 100, 10)]); // older than A@40
    expect(buffer.epoch).toBe(epoch + 1);
  });

  it('assigns increasing seq numbers so consumers can process only what is new', () => {
    const buffer = new TemplateBuffer();
    buffer.add([tpl('A', 100, 10)]);
    const lastSeq = Math.max(...buffer.entries().map(e => e.seq));
    buffer.add([tpl('B', 100, 5)]);
    const fresh = buffer.entries().filter(e => e.seq > lastSeq);
    expect(fresh.map(e => e.data.pool_name)).toEqual(['B']);
  });

  it('skips pools rejected by the filter', () => {
    const buffer = new TemplateBuffer();
    buffer.add([
      tpl('A', 100, 1),
      tpl('Hidden', 100, 3),
    ], pool => pool !== 'Hidden');
    expect(buffer.entries().map(e => e.data.pool_name)).toEqual(['A']);
    expect(buffer.currentHeight).toBe(100);
  });
});

describe('TemplateBuffer window trimming', () => {
  it('keeps the current height and the two before it', () => {
    const buffer = new TemplateBuffer({ heights: 3 });
    buffer.setTip(99);
    buffer.add([tpl('A', 98, 1), tpl('A', 99, 2), tpl('A', 100, 3)]);
    expect(buffer.entries().map(e => e.data.height)).toEqual([98, 99, 100]);

    // A new block moves the window: 98 drops out.
    buffer.setTip(100);
    expect(buffer.currentHeight).toBe(101);
    expect(buffer.entries().map(e => e.data.height)).toEqual([99, 100]);

    // Templates below the window are not added.
    expect(buffer.add([tpl('B', 98, 4)])).toBe(0);
  });

  it('follows templates ahead of the tip (a block the backend has not seen yet)', () => {
    const buffer = new TemplateBuffer({ heights: 2 });
    buffer.setTip(99);
    buffer.add([tpl('A', 99, 1), tpl('A', 100, 2), tpl('A', 101, 3)]);
    expect(buffer.currentHeight).toBe(101);
    expect(buffer.entries().map(e => e.data.height)).toEqual([100, 101]);
  });

  it('ignores heights far above the tip, so a stray height cannot empty the window', () => {
    const buffer = new TemplateBuffer();
    buffer.setTip(99);
    buffer.add([tpl('A', 100, 1), tpl('X', 6_976_415, 2)]);
    expect(buffer.currentHeight).toBe(100);
    expect(buffer.entries().map(e => e.data.pool_name)).toEqual(['A']);
  });

  it('never moves the tip backwards (re-indexed old blocks)', () => {
    const buffer = new TemplateBuffer();
    buffer.setTip(100);
    expect(buffer.setTip(90)).toBe(false);
    expect(buffer.tipHeight).toBe(100);
  });

  it('caps rows, dropping the oldest first', () => {
    const buffer = new TemplateBuffer({ maxRows: 3 });
    buffer.add([tpl('A', 100, 1), tpl('B', 100, 2), tpl('C', 100, 3), tpl('D', 100, 4), tpl('E', 100, 5)]);
    expect(buffer.size).toBe(3);
    expect(buffer.entries().map(e => e.data.pool_name)).toEqual(['C', 'D', 'E']);
  });
});

describe('per-visual selectors', () => {
  const buffer = new TemplateBuffer();
  buffer.setTip(99);
  buffer.add([
    tpl('A', 99, 1),
    tpl('B', 99, 2),
    tpl('A', 100, 50),
    tpl('A', 100, 70),
    tpl('C', 100, 60),
  ]);
  buffer.add([tpl('C', 100, 80)]);
  const entries = buffer.entries();

  it('latestPerPool: each pool\'s latest template, oldest first', () => {
    expect(latestPerPool(entries).map(e => `${e.data.pool_name}@${e.timeMs - BASE_MS}`))
      .toEqual(['B@2', 'A@70', 'C@80']);
  });

  it('latestPerPool: minHeight drops pools with nothing recent enough', () => {
    expect(latestPerPool(entries, { minHeight: 100 }).map(e => e.data.pool_name)).toEqual(['A', 'C']);
  });

  it('applies the pool filter to pre-filled rows exactly like live ones', () => {
    const isPoolVisible = (pool: string) => pool !== 'A';
    expect(latestPerPool(entries, { isPoolVisible }).map(e => e.data.pool_name)).toEqual(['B', 'C']);
    expect(chartWindow(entries, BASE_MS, { isPoolVisible }).every(e => e.data.pool_name !== 'A')).toBe(true);
  });

  it('chartWindow: everything after the cutoff plus each pool\'s last template before it', () => {
    expect(chartWindow(entries, BASE_MS + 55).map(e => `${e.data.pool_name}@${e.timeMs - BASE_MS}`))
      .toEqual(['B@2', 'A@50', 'C@60', 'A@70', 'C@80']);
  });
});

describe('entry identity', () => {
  it('keeps the same entry and template object across snapshots, so consumers can cache per template', () => {
    const buffer = new TemplateBuffer();
    buffer.setTip(99);
    buffer.add([tpl('A', 100, 1), tpl('B', 100, 2)]);
    const first = buffer.entries();
    buffer.add([tpl('C', 100, 3)]);
    // The stream repeating a buffered template doesn't replace it either.
    buffer.add([tpl('A', 100, 1)]);
    const second = buffer.entries();
    expect(second).not.toBe(first);
    expect(second[0]).toBe(first[0]);
    expect(second[0].data).toBe(first[0].data);
    expect(second[1].data).toBe(first[1].data);
  });
});

describe('other-chain templates (collectors don\'t tag them)', () => {
  it('are kept out by the tip bounds: far above the tip, and below the kept height range', () => {
    const buf = new TemplateBuffer({ heights: 3 });
    buf.setTip(976_400);
    const added = buf.add([
      tpl('btc', 976_401, 1),
      tpl('other-high', 6_976_415, 2),   // another chain's height far above Bitcoin's
      tpl('other-low', 915_000, 3),      // another chain far below the kept range
    ]);
    expect(added).toBe(1);
    expect(buf.entries().map(e => e.data.pool_name)).toEqual(['btc']);
  });

  it('one that arrives before the first tip is pruned when the tip arrives, and Bitcoin work comes back', () => {
    const buf = new TemplateBuffer({ heights: 3 });
    buf.add([tpl('other-high', 6_976_415, 1)]);      // the live stream can beat the pre-fill's tip
    buf.setTip(976_400);
    expect(buf.entries()).toEqual([]);
    expect(buf.add([tpl('btc', 976_401, 2)])).toBe(1); // the pre-fill (or the next live template) is accepted
    expect(buf.currentHeight).toBe(976_401);
  });
});

describe('gaps (change detection must not compare across missed templates)', () => {
  const gapOf = (b: TemplateBuffer, job: string) => b.entries().find(e => e.data.job_id === job)?.gapBefore === true;
  const live = (b: TemplateBuffer, t: StratumV1Data[]) => b.add(t, undefined, { live: true });

  it('marks only the next live template of a throttled pool', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 0), tpl('B', 100, 1)]);
    b.markGap('A');
    live(b, [tpl('A', 100, 10), tpl('B', 100, 11), tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-10')).toBe(true);
    expect(gapOf(b, 'B-11')).toBe(false);
    expect(gapOf(b, 'A-20')).toBe(false);
  });

  it('marks the next live template of every pool after a pause or reconnect, not a pool seen for the first time', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 0), tpl('B', 100, 1)]);
    b.markGap();
    live(b, [tpl('A', 100, 10), tpl('C', 100, 12)]);
    live(b, [tpl('B', 100, 15), tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-10')).toBe(true);
    expect(gapOf(b, 'B-15')).toBe(true);
    expect(gapOf(b, 'C-12')).toBe(false);
    expect(gapOf(b, 'A-20')).toBe(false);
  });

  it('the first live template after the pre-fill follows a gap unless the two share a template', () => {
    const b = new TemplateBuffer();
    b.add([tpl('A', 100, 0), tpl('A', 100, 5)]); // pre-fill
    live(b, [tpl('A', 100, 10), tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-5')).toBe(false);
    expect(gapOf(b, 'A-10')).toBe(true); // nothing proves A-5 and A-10 were consecutive
    expect(gapOf(b, 'A-20')).toBe(false);

    const c = new TemplateBuffer();
    c.add([tpl('A', 100, 0), tpl('A', 100, 5)]);
    live(c, [tpl('A', 100, 5), tpl('A', 100, 10)]); // A-5 arrived from both: the stream saw A-5 then A-10
    expect(gapOf(c, 'A-10')).toBe(false);
  });

  it('a pre-fill landing after the first live templates: the seam is judged then (and the epoch bumps to rebuild)', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 10), tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-10')).toBe(false); // nothing before it yet
    const epoch = b.epoch;
    b.add([tpl('A', 100, 0), tpl('A', 100, 5)]);
    expect(gapOf(b, 'A-10')).toBe(true);
    expect(b.epoch).toBeGreaterThan(epoch);

    const c = new TemplateBuffer();
    live(c, [tpl('A', 100, 10), tpl('A', 100, 20)]);
    c.add([tpl('A', 100, 5), tpl('A', 100, 10)]); // the read has A-5 and A-10: consecutive
    expect(gapOf(c, 'A-10')).toBe(false);
  });

  it('a later history read that has both sides of the seam closes it, and the epoch bumps so the chart rebuilds', () => {
    const b = new TemplateBuffer();
    b.add([tpl('A', 100, 0), tpl('A', 100, 5)]);
    live(b, [tpl('A', 100, 10), tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-10')).toBe(true);
    const epoch = b.epoch;
    b.add([tpl('A', 100, 0), tpl('A', 100, 5), tpl('A', 100, 10)]); // the database caught up to A-10
    expect(gapOf(b, 'A-10')).toBe(false);
    expect(b.epoch).toBe(epoch + 1);
    expect(b.pendingGaps(60_000)).toBe(0);
  });

  it('a history read fills in the templates a reconnect missed', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 0)]);
    b.markGap(); // stream dropped
    live(b, [tpl('A', 100, 30)]);
    expect(gapOf(b, 'A-30')).toBe(true);
    expect(b.add([tpl('A', 100, 0), tpl('A', 100, 10), tpl('A', 100, 20), tpl('A', 100, 30)])).toBe(2);
    expect(b.entries().map(e => [e.data.job_id, !!e.gapBefore])).toEqual([
      ['A-0', false], ['A-10', false], ['A-20', false], ['A-30', false],
    ]);
  });

  it('a read that does not reach back to the last template before the gap moves the gap to its oldest row', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 0)]);
    b.markGap();
    live(b, [tpl('A', 100, 30)]);
    const gaps = b.gapVersion;
    b.add([tpl('A', 100, 20), tpl('A', 100, 30)]); // A-0 is older than the read covers
    expect(gapOf(b, 'A-20')).toBe(true); // A-0 -> A-20 unproven
    expect(gapOf(b, 'A-30')).toBe(false); // A-20 -> A-30 is in the read
    expect(b.gapVersion).toBeGreaterThan(gaps);
  });

  it('a read the database has not caught up for leaves the newest live template after the gap open', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 0)]);
    b.markGap();
    live(b, [tpl('A', 100, 30)]);
    b.add([tpl('A', 100, 0), tpl('A', 100, 10)]); // A-30 not written yet
    expect(gapOf(b, 'A-10')).toBe(false);
    expect(gapOf(b, 'A-30')).toBe(true);
    expect(b.pendingGaps(60_000)).toBe(1);
    expect(b.pendingGaps(10)).toBe(1); // A-30 is the newest
    expect(b.pendingGaps(-1)).toBe(0);
  });

  it('links neighbours in receive order (own receive time), the order change detection compares in', () => {
    const b = new TemplateBuffer();
    // History row X: first seen at 8 on another connection, received on its own at 12. Live Y received at 10.
    b.add([tpl('A', 100, 12, { job_id: 'X', timestamp: hexNsFromPostgres(8), received_timestamp: hexNsFromPostgres(12) })]);
    live(b, [tpl('A', 100, 10, { job_id: 'Y' })]);
    expect(gapOf(b, 'Y')).toBe(false); // first in receive order
    expect(gapOf(b, 'X')).toBe(true); // Y (live) -> X (history): nothing saw both
  });

  it('a pre-fill landing late takes the gap onto the live template after it', () => {
    const b = new TemplateBuffer();
    live(b, [tpl('A', 100, 10)]);
    b.markGap(); // paused / stream error
    b.add([tpl('A', 100, 5), tpl('A', 100, 8)]); // older rows from the pre-fill
    expect(gapOf(b, 'A-5')).toBe(false);
    expect(gapOf(b, 'A-8')).toBe(false);
    expect(gapOf(b, 'A-10')).toBe(true); // A-8 (read) -> A-10 (stream): nothing saw both
    live(b, [tpl('A', 100, 20)]);
    expect(gapOf(b, 'A-20')).toBe(true);
  });

  it('keys a history row on its own receive time, so the stream copy of the same template is not buffered twice', () => {
    const b = new TemplateBuffer();
    // History: shown with the first-seen time of a copy on another connection (earlier), plus its own receive time.
    b.add([tpl('A', 100, 10, { timestamp: hexNsFromPostgres(8), received_timestamp: hexNsFromPostgres(10) })]);
    live(b, [tpl('A', 100, 10)]); // the live stream: its own receive time
    expect(b.size).toBe(1);
  });
});

describe('templates left out between two others', () => {
  const gaps = (b: TemplateBuffer) => b.entries().filter(e => e.gapBefore).map(e => e.data.job_id);

  it('a trimmed template between two kept ones leaves the later one a gap, permanently, without requesting backfill', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    // X at 100, a stale Y at 98 (the oldest kept height), Z at 100: one live run.
    for (const t of [tpl('A', 100, 0), tpl('A', 98, 10), tpl('A', 100, 20)]) b.add([t], undefined, { live: true });
    expect(gaps(b)).toEqual([]);
    const epoch = b.epoch;
    const gv = b.gapVersion;
    b.setTip(100); // 98 drops out of the kept heights
    expect(b.entries().map(e => e.data.job_id)).toEqual(['A-0', 'A-20']);
    expect(gaps(b)).toEqual(['A-20']);
    expect(b.epoch).toBeGreaterThan(epoch); // the flag changed on an entry already handed out
    expect(b.gapVersion).toBe(gv); // permanent cut cannot be filled by a history read (#358)
    expect(b.pendingGaps(Infinity)).toBe(0);
    b.add([tpl('A', 100, 0), tpl('A', 100, 20)]); // a read with both can't prove it: Y was between
    expect(gaps(b)).toEqual(['A-20']);
    expect(b.pendingGaps(Infinity)).toBe(0);
  });

  it('a live template below the kept heights cuts the pool permanently without requesting backfill', () => {
    const b = new TemplateBuffer();
    b.setTip(100);
    b.add([tpl('A', 101, 0)], undefined, { live: true });
    const gv = b.gapVersion;
    b.add([tpl('A', 97, 10)], undefined, { live: true }); // below the kept heights: not added
    b.add([tpl('A', 101, 20)], undefined, { live: true });
    expect(b.entries().map(e => e.data.job_id)).toEqual(['A-0', 'A-20']);
    expect(gaps(b)).toEqual(['A-20']);
    expect(b.gapVersion).toBe(gv);
    expect(b.pendingGaps(Infinity)).toBe(0);
    // A history read (which only fetches kept heights tip-1..tip+1) must not falsely bridge across height 97.
    b.add([tpl('A', 101, 0), tpl('A', 101, 20)]);
    expect(gaps(b)).toEqual(['A-20']);
    expect(b.pendingGaps(Infinity)).toBe(0);
  });

  it('a history row below the kept heights splits the response permanently without requesting backfill', () => {
    const b = new TemplateBuffer();
    b.setTip(100);
    b.add([tpl('A', 101, 0), tpl('A', 97, 10), tpl('A', 101, 20), tpl('B', 101, 5), tpl('B', 101, 25)]);
    expect(gaps(b)).toEqual(['A-20']);
    expect(b.gapVersion).toBe(0);
    expect(b.pendingGaps(Infinity)).toBe(0);
  });

  it('a throttled burst gap (backfill: false) marks gapBefore for change detection without triggering backfill', () => {
    const b = new TemplateBuffer();
    b.setTip(100);
    b.add([tpl('A', 101, 0), tpl('A', 101, 5)], undefined, { live: true });
    const gv = b.gapVersion;
    b.markGap('A', { backfill: false }); // server-throttled burst (#358)
    b.add([tpl('A', 101, 15), tpl('A', 101, 20)], undefined, { live: true });
    expect(gaps(b)).toEqual(['A-15']);
    expect(b.gapVersion).toBe(gv);
    expect(b.pendingGaps(Infinity)).toBe(0);
    // A later history read (triggered for another reason) can still heal the burst gap.
    b.add([tpl('A', 101, 0), tpl('A', 101, 5), tpl('A', 101, 10), tpl('A', 101, 15), tpl('A', 101, 20)]);
    expect(gaps(b)).toEqual([]);
    expect(b.pendingGaps(Infinity)).toBe(0);

    // A real disconnect overrides a prior burst mark so real outages still backfill.
    b.markGap('A', { backfill: false });
    b.markGap(); // real disconnect
    b.add([tpl('A', 101, 40)], undefined, { live: true });
    expect(gaps(b)).toEqual(['A-40']);
    expect(b.gapVersion).toBeGreaterThan(gv);
    expect(b.pendingGaps(Infinity)).toBe(1);
  });
});

describe('page load with the stream replay', () => {
  // The stream's replay (lib/streamHub.ts) reaches back past what the history read has, so the two overlap.
  const sent = Array.from({ length: 8 }, (_, i) => tpl('A', 100, i * 10));
  for (const order of ['history first', 'replay first']) {
    it(`no gap when the replay overlaps the history read (${order})`, () => {
      const b = new TemplateBuffer();
      const history = () => b.add(sent.slice(0, 5));
      if (order === 'history first') history();
      b.add(sent.slice(3, 7), undefined, { live: true }); // the replay
      b.add([sent[7]], undefined, { live: true });
      if (order === 'replay first') history();
      expect(b.entries().filter(e => e.gapBefore)).toEqual([]);
      expect(b.pendingGaps(Infinity)).toBe(0);
    });
  }

  it('a replay that does not reach the history read leaves the gap for a re-read', () => {
    const b = new TemplateBuffer();
    b.add(sent.slice(0, 3));
    b.add(sent.slice(4, 8), undefined, { live: true });
    expect(b.pendingGaps(Infinity)).toBe(1);
  });
});

describe('gaps: property test against a known sequence', () => {
  // A pool sends templates 0..N-1 on one connection. The page sees some of them live (with gaps it is told about:
  // pauses, reconnects, throttling) and some history reads (everything from a cutoff up to what the database has
  // written so far). Whatever happens, two neighbours not flagged gapBefore must be consecutive in what the pool sent.
  function rng(seed: number) {
    let x = seed >>> 0;
    return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  }

  it('never leaves two non-consecutive templates comparable, and a full read proves everything', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const N = 40;
      const sent = Array.from({ length: N }, (_, i) => tpl('A', 100, i * 10));
      const b = new TemplateBuffer();
      let streaming = r() < 0.5; // the stream may start before or after the pre-fill
      let written = 0; // the database has sent[0..written)
      let connecting = true; // the next live template is a new connection's first
      for (let i = 0; i < N; i++) {
        written = Math.max(written, Math.min(N, i - Math.floor(r() * 4))); // the database lags a few templates
        const roll = r();
        if (roll < 0.12) {
          b.markGap(r() < 0.5 ? undefined : 'A'); // a gap the page knows about; this template is missed
          streaming = true;
          connecting = true;
          continue;
        }
        if (roll < 0.2) {
          // A history read: from a cutoff (or the start) to what's written.
          const from = r() < 0.3 ? 0 : Math.max(0, written - 1 - Math.floor(r() * 10));
          b.add(sent.slice(from, written));
        }
        if (streaming && connecting) {
          // A new connection may start with the server's replay: the templates its consumer saw just before, a
          // contiguous stretch ending right before this one (app/api/stream, lib/streamHub.ts).
          connecting = false;
          if (r() < 0.6) b.add(sent.slice(Math.max(0, i - 1 - Math.floor(r() * 6)), i), undefined, { live: true });
        }
        if (streaming) b.add([sent[i]], undefined, { live: true });
        else if (r() < 0.3) streaming = true;
      }
      const byIndex = new Map(sent.map((t, i) => [t.job_id, i]));
      const check = () => {
        const list = b.entries().slice().sort((x, y) => x.recvMs - y.recvMs);
        for (let k = 1; k < list.length; k++) {
          if (list[k].gapBefore) continue;
          expect(byIndex.get(list[k].data.job_id)! - byIndex.get(list[k - 1].data.job_id)!, `seed ${seed} at ${k}`).toBe(1);
        }
      };
      check();
      b.add(sent); // a read that has everything
      check();
      expect(b.pendingGaps(Infinity), `seed ${seed}`).toBe(0);
    }
  });
});

describe('cross-connection merging (#397)', () => {
  const live = (b: TemplateBuffer, t: StratumV1Data[]) => b.add(t, undefined, { live: true });
  const copyOn = (
    base: StratumV1Data,
    site: string,
    offsetMs: number,
    extra: Partial<StratumV1Data> = {},
  ): StratumV1Data => ({
    ...base,
    site,
    replica: 'a',
    timestamp: hexNs(offsetMs),
    received_timestamp: undefined,
    job_id: `${site}-${base.ntime}`,
    extranonce1: site === 'site1' ? '1111' : '2222',
    coinbase1: site === 'site1' ? 'aa01' : 'bb01',
    coinbase2: site === 'site1' ? 'cc01' : 'dd01',
    ...extra,
  });

  it('merges live stream (connection A) and prefill/backfill (connection B) without false gapBefore', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const jobs = [1, 2, 3, 4].map(i => tpl('PoolA', 100, i * 1000, {
      merkle_branches: [`${i}`.padStart(64, '0')],
    }));

    // Prefill comes from connection B (50 ms later than connection A).
    b.add([
      copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) }),
      copyOn(jobs[1], 'site2', 2050, { timestamp: hexNsFromPostgres(2050), received_timestamp: hexNsFromPostgres(2050) }),
    ]);

    // Live stream comes from connection A (which cannot write to Postgres): overlaps on jobs[1] and continues.
    live(b, [
      copyOn(jobs[1], 'site1', 2000),
      copyOn(jobs[2], 'site1', 3000),
      copyOn(jobs[3], 'site1', 4000),
    ]);

    // A subsequent backfill read also returns connection B's rows for the whole window.
    expect(b.add([
      copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) }),
      copyOn(jobs[1], 'site2', 2050, { timestamp: hexNsFromPostgres(2050), received_timestamp: hexNsFromPostgres(2050) }),
      copyOn(jobs[2], 'site2', 3050, { timestamp: hexNsFromPostgres(3050), received_timestamp: hexNsFromPostgres(3050) }),
      copyOn(jobs[3], 'site2', 4050, { timestamp: hexNsFromPostgres(4050), received_timestamp: hexNsFromPostgres(4050) }),
    ])).toBe(0);

    const entries = b.entries();
    expect(entries).toHaveLength(4);
    expect(entries.every(e => !e.gapBefore)).toBe(true);
    expect(b.pendingGaps(60_000)).toBe(0);
    // Earliest receive time preserved for every merged template.
    expect(entries.map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1050, 2000, 3000, 4000]);
    // Observation segments are unioned on merged entries.
    expect(entries[1].segs.length).toBeGreaterThanOrEqual(2);
    expect(entries[2].segs.length).toBeGreaterThanOrEqual(2);
  });

  it('closes an initial prefill/stream seam when backfill arrives from another connection', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const jobs = [1, 2, 3].map(i => tpl('PoolA', 100, i * 1000));

    // Prefill from connection B stops before live stream starts on connection A.
    b.add([copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) })]);
    live(b, [copyOn(jobs[1], 'site1', 2000), copyOn(jobs[2], 'site1', 3000)]);

    expect(b.entries().map(e => !!e.gapBefore)).toEqual([false, true, false]);
    const epochBefore = b.epoch;

    // Backfill from connection B covers all three: merges into the live entries and closes the seam.
    b.add([
      copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) }),
      copyOn(jobs[1], 'site2', 2050, { timestamp: hexNsFromPostgres(2050), received_timestamp: hexNsFromPostgres(2050) }),
      copyOn(jobs[2], 'site2', 3050, { timestamp: hexNsFromPostgres(3050), received_timestamp: hexNsFromPostgres(3050) }),
    ]);

    expect(b.size).toBe(3);
    expect(b.entries().map(e => !!e.gapBefore)).toEqual([false, false, false]);
    expect(b.pendingGaps(60_000)).toBe(0);
    expect(b.epoch).toBeGreaterThan(epochBefore);
  });

  it('links consecutive live bars cleanly when the history read has no rows for the pool', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    // History has rows only for another pool.
    b.add([tpl('OtherPool', 100, 500)]);
    live(b, [tpl('PoolA', 100, 1000), tpl('PoolA', 100, 2000), tpl('PoolA', 100, 3000)]);
    // Backfill still has no rows for PoolA.
    b.add([tpl('OtherPool', 100, 500), tpl('OtherPool', 100, 2500)]);

    const poolA = b.entries().filter(e => e.data.pool_name === 'PoolA');
    expect(poolA).toHaveLength(3);
    expect(poolA.every(e => !e.gapBefore)).toBe(true);
  });

  it('keeps the earliest receive time regardless of whether the earlier copy arrives first or second', () => {
    const job = tpl('PoolA', 100, 2000);
    const earlier = copyOn(job, 'site1', 2000);
    const later = copyOn(job, 'site2', 2080, { timestamp: hexNsFromPostgres(2080), received_timestamp: hexNsFromPostgres(2080) });

    // Later arrives first, then earlier arrives: updates timeMs, recvMs, data, and bumps epoch.
    const b1 = new TemplateBuffer();
    b1.add([later]);
    const epoch1 = b1.epoch;
    const version1 = b1.version;
    expect(live(b1, [earlier])).toBe(0);
    expect(b1.size).toBe(1);
    expect(Math.round(b1.entries()[0].timeMs - BASE_MS)).toBe(2000);
    expect(b1.entries()[0].data).toBe(earlier);
    expect(b1.epoch).toBe(epoch1 + 1);
    expect(b1.version).toBeGreaterThan(version1);

    // Earlier arrives first, then later arrives: keeps earlier copy and object identity.
    const b2 = new TemplateBuffer();
    live(b2, [earlier]);
    const firstData = b2.entries()[0].data;
    expect(b2.add([later])).toBe(0);
    expect(b2.size).toBe(1);
    expect(Math.round(b2.entries()[0].timeMs - BASE_MS)).toBe(2000);
    expect(b2.entries()[0].data).toBe(firstData);
    expect(b2.entries()[0].segs).toHaveLength(2);
  });

  it('never lets a VPN copy overwrite a non-VPN receive time, and lets a non-VPN copy replace a VPN-only copy', () => {
    const job = tpl('PoolA', 100, 2000);
    const nonVpn = copyOn(job, 'site1', 2050);
    const vpnEarlier = copyOn(job, 'site2', 1900, { vpn: true });

    // Non-VPN already buffered; earlier VPN copy must not overwrite its receive time or data.
    const b1 = new TemplateBuffer();
    live(b1, [nonVpn]);
    b1.add([vpnEarlier]);
    expect(b1.size).toBe(1);
    expect(Math.round(b1.entries()[0].timeMs - BASE_MS)).toBe(2050);
    expect(b1.entries()[0].data).toBe(nonVpn);
    expect(b1.entries()[0].data.vpn).toBeUndefined();

    // VPN-only copy buffered first; later non-VPN copy must replace its receive time and data.
    const b2 = new TemplateBuffer();
    b2.add([vpnEarlier]);
    const epochBefore = b2.epoch;
    live(b2, [nonVpn]);
    expect(b2.size).toBe(1);
    expect(Math.round(b2.entries()[0].timeMs - BASE_MS)).toBe(2050);
    expect(b2.entries()[0].data).toBe(nonVpn);
    expect(b2.entries()[0].data.vpn).toBeUndefined();
    expect(b2.epoch).toBe(epochBefore + 1);
  });

  it('still sets gapBefore when a template is genuinely missed between observations', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const jobs = [1, 2, 3, 4].map(i => tpl('PoolA', 100, i * 1000));

    live(b, [copyOn(jobs[0], 'site1', 1000)]);
    b.markGap('PoolA'); // stream missed jobs[1]
    live(b, [copyOn(jobs[2], 'site1', 3000), copyOn(jobs[3], 'site1', 4000)]);

    // Partial backfill from connection B without the missed template leaves the gap intact.
    b.add([copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) })]);
    expect(b.entries().map(e => !!e.gapBefore)).toEqual([false, true, false]);

    // Once backfill brings the missed template jobs[1], the gap closes cleanly.
    b.add([
      copyOn(jobs[0], 'site2', 1050, { timestamp: hexNsFromPostgres(1050), received_timestamp: hexNsFromPostgres(1050) }),
      copyOn(jobs[1], 'site2', 2050, { timestamp: hexNsFromPostgres(2050), received_timestamp: hexNsFromPostgres(2050) }),
      copyOn(jobs[2], 'site2', 3050, { timestamp: hexNsFromPostgres(3050), received_timestamp: hexNsFromPostgres(3050) }),
    ]);
    expect(b.size).toBe(4);
    expect(b.entries().map(e => !!e.gapBefore)).toEqual([false, false, false, false]);
  });

  it('preserves same-connection live exact re-sends and clean_jobs transitions', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const base = tpl('PoolA', 100, 1000, {
      merkle_branches: ['aa'.repeat(32)],
      ntime: '69d72a43',
      clean_jobs: false,
      site: 'site1',
      replica: 'a',
    });
    const resend = {
      ...base,
      timestamp: hexNs(6000),
      job_id: 'PoolA-6000',
      clean_jobs: true,
    };

    expect(live(b, [base])).toBe(1);
    expect(live(b, [resend])).toBe(1);
    expect(b.size).toBe(2);
    const entries = b.entries();
    expect(entries.map(e => e.data.clean_jobs)).toEqual([false, true]);
    expect(entries.map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 6000]);
    expect(entries.every(e => !e.gapBefore)).toBe(true);
  });

  it('keeps two empty templates with identical merkle_branches and ntime in the same segment or history read', () => {
    const empty1 = tpl('PoolA', 100, 1000, { merkle_branches: [], ntime: '69d72a43', site: 'site1', replica: 'a' });
    const empty2 = { ...empty1, timestamp: hexNs(1200), job_id: 'PoolA-1200' };

    const liveBuf = new TemplateBuffer();
    liveBuf.setTip(99);
    expect(live(liveBuf, [empty1, empty2])).toBe(2);
    expect(liveBuf.size).toBe(2);
    expect(liveBuf.entries().every(e => !e.gapBefore)).toBe(true);

    const histBuf = new TemplateBuffer();
    histBuf.setTip(99);
    expect(histBuf.add([
      { ...empty1, timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000) },
      { ...empty2, timestamp: hexNsFromPostgres(1200), received_timestamp: hexNsFromPostgres(1200) },
    ])).toBe(2);
    expect(histBuf.size).toBe(2);
    expect(histBuf.entries().every(e => !e.gapBefore)).toBe(true);
  });

  it('preserves copy_no 1 and 2 from history and pairs cross-connection live occurrences without collapsing them', () => {
    const templateContent = tpl('PoolA', 100, 2000, {
      merkle_branches: ['cc'.repeat(32)],
      ntime: '69d72a43',
      clean_jobs: false,
    });
    const nextJob = tpl('PoolA', 100, 4000, {
      merkle_branches: ['dd'.repeat(32)],
      ntime: '69d72a45',
      clean_jobs: false,
    });

    // History prefill (connection B) returns copy_no 1 (2050 ms) and copy_no 2 (3050 ms) from templates_dedup.
    const h1 = copyOn(templateContent, 'site2', 2050, {
      timestamp: hexNsFromPostgres(2050), received_timestamp: hexNsFromPostgres(2050), job_id: 'b-copy1',
    });
    const h2 = copyOn(templateContent, 'site2', 3050, {
      timestamp: hexNsFromPostgres(3050), received_timestamp: hexNsFromPostgres(3050), job_id: 'b-copy2',
    });
    const h3 = copyOn(nextJob, 'site2', 4050, {
      timestamp: hexNsFromPostgres(4050), received_timestamp: hexNsFromPostgres(4050), job_id: 'b-next',
    });

    // Scenario A: history first, then live (connection A) joins on copy_no 2 and continues to nextJob.
    const b1 = new TemplateBuffer();
    b1.setTip(99);
    expect(b1.add([h1, h2])).toBe(2);
    const l2 = copyOn(templateContent, 'site1', 3000, { job_id: 'a-copy2' });
    const l3 = copyOn(nextJob, 'site1', 4000, { job_id: 'a-next' });
    expect(live(b1, [l2, l3])).toBe(1); // l2 merges into copy_no 2 (h2), l3 is new
    expect(b1.add([h1, h2, h3])).toBe(0); // backfill pairs h1->copy1, h2->copy2, h3->l3 cleanly

    expect(b1.size).toBe(3);
    expect(b1.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([2050, 3000, 4000]);
    expect(b1.entries().every(e => !e.gapBefore)).toBe(true);

    // Scenario B: live (connection A) starts mid-height with only copy_no 2, then prefill (connection B) lands with both copy_no 1 and 2.
    const b2 = new TemplateBuffer();
    b2.setTip(99);
    expect(live(b2, [l2, l3])).toBe(2);
    expect(b2.add([h1, h2])).toBe(1); // h2 pairs with l2 (50 ms apart); h1 inserted as distinct copy_no 1
    expect(b2.size).toBe(3);
    expect(b2.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([2050, 3000, 4000]);
    expect(b2.entries().every(e => !e.gapBefore)).toBe(true);
  });

  it('keeps a live re-send after markGap open as a gap and cleans up content index on trim', () => {
    const b = new TemplateBuffer({ heights: 2 });
    b.setTip(99);
    const t1 = tpl('PoolA', 100, 1000, { ntime: '69d72a43', site: 'site1', replica: 'a' });
    const t1Resend = { ...t1, timestamp: hexNs(4000), job_id: 'PoolA-4000' };

    live(b, [t1]);
    b.markGap('PoolA'); // stream dropped between t1 and t1Resend
    expect(live(b, [t1Resend])).toBe(1);
    expect(b.size).toBe(2);
    expect(b.entries().map(e => !!e.gapBefore)).toEqual([false, true]);

    // Advancing the tip evicts height 100; a fresh template at the new height works cleanly without stale index entries.
    b.setTip(101);
    expect(b.size).toBe(0);
    const newer = tpl('PoolA', 102, 5000, { ntime: '69d72a50', site: 'site1', replica: 'a' });
    expect(live(b, [newer])).toBe(1);
    expect(b.size).toBe(1);
  });

  it('does not cross copy_no 1 and 2 when cross-site lag exceeds half the re-send interval', () => {
    const emptyBase = tpl('PoolA', 100, 1000, { merkle_branches: [], ntime: '69d72a43', clean_jobs: false });

    for (const lagMs of [50, 101, 143, 150]) {
      const h1 = copyOn(emptyBase, 'site1', 1000, {
        timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000), job_id: 'h-1',
      });
      const h2 = copyOn(emptyBase, 'site1', 1200, {
        timestamp: hexNsFromPostgres(1200), received_timestamp: hexNsFromPostgres(1200), job_id: 'h-2',
      });
      const l1 = copyOn(emptyBase, 'site2', 1000 + lagMs, { job_id: 'l-1' });
      const l2 = copyOn(emptyBase, 'site2', 1200 + lagMs, { job_id: 'l-2' });

      // 1. History-first batch, then live batch
      const bBatch = new TemplateBuffer();
      bBatch.setTip(99);
      bBatch.add([h1, h2]);
      expect(live(bBatch, [l1, l2])).toBe(0);
      expect(bBatch.size).toBe(2);
      expect(bBatch.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
      expect(bBatch.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);

      // 2. History-first batch, then live arriving sequentially one-by-one
      const bSeq = new TemplateBuffer();
      bSeq.setTip(99);
      bSeq.add([h1, h2]);
      live(bSeq, [l1]);
      live(bSeq, [l2]);
      expect(bSeq.size).toBe(2);
      expect(bSeq.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
      expect(bSeq.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);

      // 3. Live-first (sequential), then history batch
      const bLiveFirst = new TemplateBuffer();
      bLiveFirst.setTip(99);
      live(bLiveFirst, [l1]);
      live(bLiveFirst, [l2]);
      expect(bLiveFirst.add([h1, h2])).toBe(0);
      expect(bLiveFirst.size).toBe(2);
      expect(bLiveFirst.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
      expect(bLiveFirst.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);

      // 4. Reverse lag: live faster than history (sequential)
      const hSlow1 = copyOn(emptyBase, 'site2', 1000 + lagMs, {
        timestamp: hexNsFromPostgres(1000 + lagMs), received_timestamp: hexNsFromPostgres(1000 + lagMs), job_id: 'hs-1',
      });
      const hSlow2 = copyOn(emptyBase, 'site2', 1200 + lagMs, {
        timestamp: hexNsFromPostgres(1200 + lagMs), received_timestamp: hexNsFromPostgres(1200 + lagMs), job_id: 'hs-2',
      });
      const lFast1 = copyOn(emptyBase, 'site1', 1000, { job_id: 'lf-1' });
      const lFast2 = copyOn(emptyBase, 'site1', 1200, { job_id: 'lf-2' });
      const bNeg = new TemplateBuffer();
      bNeg.setTip(99);
      bNeg.add([hSlow1, hSlow2]);
      live(bNeg, [lFast1]);
      live(bNeg, [lFast2]);
      expect(bNeg.size).toBe(2);
      expect(bNeg.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
      expect(bNeg.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);
    }
  });

  it('pairs a 5 s re-send with 4 s cross-site lag monotonically without swapping, and handles mid-height join on copy_no 2', () => {
    const base = tpl('PoolA', 100, 1000, { merkle_branches: ['ee'.repeat(32)], ntime: '69d72a43', clean_jobs: false });
    const h1 = copyOn(base, 'site1', 1000, {
      timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000), job_id: 'h-1000',
    });
    const h2 = copyOn(base, 'site1', 6000, {
      timestamp: hexNsFromPostgres(6000), received_timestamp: hexNsFromPostgres(6000), job_id: 'h-6000',
    });
    const l1 = copyOn(base, 'site2', 5000, { job_id: 'l-5000' });
    const l2 = copyOn(base, 'site2', 10000, { job_id: 'l-10000' });

    // Batch and sequential: both keep (1000<->5000, 6000<->10000).
    for (const sequential of [false, true]) {
      const b = new TemplateBuffer();
      b.setTip(99);
      b.add([h1, h2]);
      if (sequential) {
        live(b, [l1]);
        live(b, [l2]);
      } else {
        live(b, [l1, l2]);
      }
      expect(b.size).toBe(2);
      expect(b.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 6000]);
      expect(b.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);
    }

    // Mid-height join on copy_no 2 alone (10000 ms) pairs with h2 (6000 ms), leaving h1 (1000 ms) intact.
    const bMid = new TemplateBuffer();
    bMid.setTip(99);
    bMid.add([h1, h2]);
    live(bMid, [l2]);
    expect(bMid.size).toBe(2);
    expect(bMid.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 6000]);
    expect(bMid.entries()[0].segs).toHaveLength(1);
    expect(bMid.entries()[1].segs).toHaveLength(2);
  });

  it('deduplicates an exact identical notification repeated within a single add() batch', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const t = tpl('PoolA', 100, 1000, { site: 'site1', replica: 'a', coinbase1: 'aa', coinbase2: 'bb' });
    expect(live(b, [t, { ...t }])).toBe(1);
    expect(b.size).toBe(1);
  });

  it('re-pairs sequentially by connection across markGap(), reconnect replay, and intervening history reads', () => {
    const emptyBase = tpl('PoolA', 100, 1000, { merkle_branches: [], ntime: '69d72a43', clean_jobs: false });
    const h1 = copyOn(emptyBase, 'site1', 1000, {
      timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000), job_id: 'h-1',
    });
    const h2 = copyOn(emptyBase, 'site1', 1200, {
      timestamp: hexNsFromPostgres(1200), received_timestamp: hexNsFromPostgres(1200), job_id: 'h-2',
    });
    const l1 = copyOn(emptyBase, 'site2', 1143, { job_id: 'l-1' });
    const l2 = copyOn(emptyBase, 'site2', 1343, { job_id: 'l-2' });

    // 1. markGap() between live copy_no 1 and copy_no 2 (200 ms re-send, 143 ms lag)
    const bGap = new TemplateBuffer();
    bGap.setTip(99);
    bGap.add([h1, h2]);
    live(bGap, [l1]);
    bGap.markGap('PoolA');
    expect(live(bGap, [l2])).toBe(0);
    expect(bGap.size).toBe(2);
    expect(bGap.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
    expect(bGap.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);

    // 1b. markGap() between live copy_no 1 and copy_no 2 (5 s re-send, 4 s lag)
    const bigBase = tpl('PoolA', 100, 1000, { merkle_branches: ['ee'.repeat(32)], ntime: '69d72a43', clean_jobs: false });
    const bh1 = copyOn(bigBase, 'site1', 1000, {
      timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000), job_id: 'bh-1',
    });
    const bh2 = copyOn(bigBase, 'site1', 6000, {
      timestamp: hexNsFromPostgres(6000), received_timestamp: hexNsFromPostgres(6000), job_id: 'bh-2',
    });
    const bl1 = copyOn(bigBase, 'site2', 5000, { job_id: 'bl-1' });
    const bl2 = copyOn(bigBase, 'site2', 10000, { job_id: 'bl-2' });
    const bBigGap = new TemplateBuffer();
    bBigGap.setTip(99);
    bBigGap.add([bh1, bh2]);
    live(bBigGap, [bl1]);
    bBigGap.markGap();
    expect(live(bBigGap, [bl2])).toBe(0);
    expect(bBigGap.size).toBe(2);
    expect(bBigGap.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 6000]);
    expect(bBigGap.entries().every(e => !e.gapBefore && e.segs.length === 2)).toBe(true);

    // 2. Reconnect replay of copy_no 1 after markGap() before copy_no 2 arrives (separate calls and combined batch)
    for (const combinedReplay of [false, true]) {
      const bReplay = new TemplateBuffer();
      bReplay.setTip(99);
      bReplay.add([h1, h2]);
      live(bReplay, [l1]);
      bReplay.markGap();
      if (combinedReplay) {
        expect(live(bReplay, [l1, l2])).toBe(0);
      } else {
        expect(live(bReplay, [l1])).toBe(0);
        expect(live(bReplay, [l2])).toBe(0);
      }
      expect(bReplay.size).toBe(2);
      expect(bReplay.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
      expect(bReplay.entries().every(e => !e.gapBefore)).toBe(true);
      // copy_no 1 keeps all accumulated segments (h1 + l0.0 + l1.0).
      expect(bReplay.entries()[0].segs).toHaveLength(3);
      expect(bReplay.entries()[1].segs).toHaveLength(2);
    }

    // 3. Intervening history read of connection B between live copy_no 1 and copy_no 2
    const bHist = new TemplateBuffer();
    bHist.setTip(99);
    bHist.add([h1, h2]);
    live(bHist, [l1]);
    const hB1 = copyOn(emptyBase, 'site2', 1143, {
      timestamp: hexNsFromPostgres(1143), received_timestamp: hexNsFromPostgres(1143), job_id: 'hb-1',
    });
    expect(bHist.add([hB1])).toBe(0); // adds h2 onto connection B's copy_no 1
    expect(live(bHist, [l2])).toBe(0);
    expect(bHist.size).toBe(2);
    expect(bHist.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1200]);
    expect(bHist.entries().every(e => !e.gapBefore)).toBe(true);
    expect(bHist.entries()[0].segs).toHaveLength(3); // h1 + l0.0 + h2
    expect(bHist.entries()[1].segs).toHaveLength(2); // h1 + l0.0
  });

  it('separates templates that share a compact bucket fingerprint but differ in prev_hash or middle merkle branches', () => {
    const b = new TemplateBuffer();
    b.setTip(99);
    const branchFirst = 'aabbccdd' + '00'.repeat(28);
    const branchMid1 = '11'.repeat(32);
    const branchMid2 = '22'.repeat(32);
    const branchLast = 'eeff0011' + 'ff'.repeat(28);

    // Same pool, height, ntime, branch count, first/last branch prefix -> same compact bucket fingerprint, different content.
    const t1 = tpl('PoolA', 100, 1000, {
      ntime: '69d72a43', prev_hash: 'aa', merkle_branches: [branchFirst, branchMid1, branchLast], site: 'site1', replica: 'a',
    });
    const t2 = tpl('PoolA', 100, 1050, {
      ntime: '69d72a43', prev_hash: 'aa', merkle_branches: [branchFirst, branchMid2, branchLast], site: 'site1', replica: 'a',
    });
    const t3 = tpl('PoolA', 100, 1100, {
      ntime: '69d72a43', prev_hash: 'bb', merkle_branches: [branchFirst, branchMid1, branchLast], site: 'site1', replica: 'a',
    });

    expect(b.add([t1, t2, t3])).toBe(3);
    expect(b.size).toBe(3);

    // Cross-connection copy of t2 merges ONLY into t2, leaving t1 and t3 untouched.
    const t2Copy = copyOn(t2, 'site2', 1020);
    expect(live(b, [t2Copy])).toBe(0);
    expect(b.size).toBe(3);
    expect(b.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1020, 1100]);
  });

  it('never cross-pairs entries inserted in the same add() when a below-floor row splits a batch into hN.0 / hN.1', () => {
    const b = new TemplateBuffer();
    b.setTip(100);
    const contentC = tpl('PoolA', 100, 1000, { merkle_branches: [], ntime: '69d72a43', clean_jobs: false });
    const c1a = copyOn(contentC, 'site1', 1000, {
      timestamp: hexNsFromPostgres(1000), received_timestamp: hexNsFromPostgres(1000), job_id: 'c1-1000',
    });
    const c1b = copyOn(contentC, 'site1', 1200, {
      timestamp: hexNsFromPostgres(1200), received_timestamp: hexNsFromPostgres(1200), job_id: 'c1-1200',
    });
    const belowFloor = tpl('PoolA', 97, 1250, { site: 'site1', replica: 'a', job_id: 'h97-1250' });
    const c2a = copyOn(contentC, 'site2', 1143, {
      timestamp: hexNsFromPostgres(1143), received_timestamp: hexNsFromPostgres(1143), job_id: 'c2-1143',
    });
    const c2b = copyOn(contentC, 'site2', 1343, {
      timestamp: hexNsFromPostgres(1343), received_timestamp: hexNsFromPostgres(1343), job_id: 'c2-1343',
    });

    expect(b.add([c1a, c1b, belowFloor, c2a, c2b])).toBe(4);
    expect(b.size).toBe(4);
    expect(b.entries().map(e => Math.round(e.timeMs - BASE_MS))).toEqual([1000, 1143, 1200, 1343]);
    expect(() => JSON.stringify(b.entries())).not.toThrow();
  });
});
