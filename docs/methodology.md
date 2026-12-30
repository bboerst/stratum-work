# How the data is measured

Words as defined in the [glossary](glossary.md).

stratum.work connects to mining pools as a miner would and records every block template a pool sends (its Stratum
`mining.notify` messages). People draw conclusions about how pools build blocks from this data, so this page explains
what each value is, how it was taken, and where its limits are.

Every measure here serves one question: how many independent block producers would have to cooperate, and how sure we can be of that number.

It describes the current code: the collector (`collector-go/`), the backend, the mempool recorder
and the web app. Changes to how something is recorded, stored or shown update this page in the same change. Field-level
details are in the other files in [`docs/`](./).

- [Kinds of values](#kinds-of-values)
- [What is recorded](#what-is-recorded)
- [Arrival times](#arrival-times)
- [Clocks](#clocks)
  - [Pool clocks](#pool-clocks)
- [Latency adjustment](#latency-adjustment)
- [Which templates belong to a height](#which-templates-belong-to-a-height)
- [Several connections per pool](#several-connections-per-pool)
- [What changed between templates](#what-changed-between-templates)
- [Who a template pays](#who-a-template-pays)
- [Home](#home)
- [The Block page](#the-block-page)
- [Blocks](#blocks)
- [Forks](#forks)
- [Template providers](#template-providers)
  - [Threshold sensitivity](#threshold-sensitivity)
- [Template positions 1-15](#template-positions-1-15)
- [First transaction fee rate](#first-transaction-fee-rate)
- [Off-mempool transactions](#off-mempool-transactions)
- [Fee revenue](#fee-revenue)
- [Connections](#connections)
- [Delivery spread](#delivery-spread)
- [Collection coverage](#collection-coverage)
- [Rolled version-bit classes](#rolled-version-bit-classes)
- [Coinbase identity](#coinbase-identity)
- [Tip disagreement](#tip-disagreement)
- [Reported hashrate](#reported-hashrate)
- [Height digest](#height-digest)
- [Older history](#older-history)

## Kinds of values

Every value is one of three kinds:

- **Observed:** recorded as received. The bytes a pool sent, the time they arrived, a fact our Bitcoin node reports
  (for example a transaction's fee and size).
- **Verified:** reconstructed and proven by a commitment. For example, a list of transactions that reproduces a
  template's merkle path is that template's transaction list, not a guess.
- **Modelled:** depends on an assumption, which is stated wherever the value is shown. For example, the latency
  adjustment assumes the network path is equally fast in both directions.

Stored data is never rewritten. Judgements such as "which pool was first" or "is this a duplicate" are made when the
data is read, from the stored facts, so they can be recomputed and checked.

Two derived results are stored, for speed, and recomputed rather than trusted:
- **Per-block analyses** (`blocks.analysis`: the fork and invalid-coinbase flags, and the coinbase parse record) are
  computed when a block is stored. When a check changes, they are recomputed over every stored block
  (`python -m coinbase_reanalysis` for the coinbase checks). Blocks from [older history](#older-history) have no fork
  flag, so a block without one is not evidence that there was no fork; the fork view reads the templates themselves.
- **The unknown- and stale-parents summaries** (`unknown_parent_pools`, `stale_parent_pools`) are kept up to date
  after each block and rebuilt from the templates with `python -m unknown_parents --backfill` and
  `python -m stale_parents --backfill`.

Both are made only from stored facts, so recomputing them gives the same answer from the same data.

## What is recorded

- Every `mining.notify` is stored losslessly: the hex fields as bytes, the numbers as numbers, so re-encoding gives
  back what the pool sent. Re-sends are kept too.
- A message that can't be stored as a template (malformed JSON, missing fields, oversized lines) is kept in a
  quarantine (`templates_rejected`) with the reason, not dropped.
- Unusual moments are recorded as events (`ingest_events`): bursts of templates, any template the collector had to
  drop because storage fell behind, each time a collector starts, and every connection to a pool (when it connected
  and subscribed, how many templates it delivered, and why it ended). So a gap in the data can be told apart from a
  pool that sent nothing.
- Each template carries the `extranonce1` and `extranonce2_length` in force on its connection when it arrived, so its
  coinbase can be rebuilt as `coinbase1 + extranonce1 + extranonce2 + coinbase2`. They come from the subscribe in the
  handshake; a later `mining.set_extranonce` replaces them for the templates after it (invalid values are ignored).
  Every change is an `extranonce` event with the old and new values. A response to the collector's own re-subscribe
  (latency probe, keep-alive) with other values is recorded the same way but not applied: the first subscription is
  assumed to stay in force, and these events check that assumption. Some pools answer every re-subscribe with the
  same other values, so a response that repeats the last one recorded on the connection is not recorded again.

**What the site serves differs from what is stored in two places,** both about our own connections, not the pools' work:

- `extranonce1` identifies our connection to the pool. The web replaces it with a pseudonym of the same length; equal
  values stay equal within a feed, so reconnects and session changes still show. Job ids are not served at all.
- Some pools write the account a job is for into the coinbase text. On our feeds that account is the collector's own
  login, so the web overwrites it with `*` characters of the same length (the operator lists such names in
  `COINBASE_REDACT`; "Mined by *****" in a feed's coinbase text is this, not what the pool sent).

A coinbase rebuilt from served data therefore has the stored layout, lengths and outputs, but not the bytes a miner
would hash: its transaction id is not the pool's. Anything proven by a commitment (a block matched to a template by
its merkle path, a coinbase fit) is computed from the stored bytes, before either replacement.

## Arrival times

A template's time (`received_at`) is when its bytes arrived at the collector (**observed**). It is the operating system
kernel's receive timestamp for the network data that carried it (`SO_TIMESTAMPNS`), stored to the microsecond. A kernel
stamp is meant not to be delayed by what the collector program happens to be doing, so busy moments shouldn't shift
it; this is not yet checked against an independent stamp.

Limits:

- When several templates arrive in one read, they share that read's timestamp.
- Where kernel timestamps aren't available, the collector falls back to its own clock right after the read. Which of
  the two a template got isn't yet recorded with it.

## Clocks

An arrival time is only as good as the clock that took it. The collector machines keep their clocks in step with
nearby stratum-1 time servers using chrony, which also reports how far off the clock might be. The worst-case error is

```text
|offset| + root dispersion + root delay / 2
```

In routine steady-state operation, the collector machines' error bound has a median of 6.0–7.4 ms per machine and a
99th percentile of 7.8–8.7 ms (measured over a 51-hour unseen window; the upper end reflects about 1 ms higher
half-round-trip NTP delay, `root delay / 2`, at one collector site). Across two collector machines, the combined
steady-state bound has a median of 13.2–14.5 ms and a 99th percentile of 15.3–16.1 ms. The clocks are measured
continuously (every 30 seconds).

Rare transient clock steps briefly exceed those steady-state bounds. On the collector machines, a maintenance-window
reboot step reached a single-machine bound of 34.4 ms (two-machine sum 41.8 ms, lasting under a minute), and one
unannounced step in the prior 30-day window reached 72.3 ms (two-machine sum 77.3 ms, lasting under four minutes). The
separate host that stamps block arrival times (`blocks.seen_at`) is also kept in step with chrony (steady-state median
about 4.1 ms, 99th percentile 6.3–8.0 ms), and experienced one unannounced step of about 490 ms (error bound 592 ms,
lasting several minutes) in the prior 30-day window.

The data also records which machine received each template (from 18 November 2026): each collector process writes an
`ingest_events` `start` row with its machine, and a template's machine is the one in the latest `start` row of its
source at or before its `received_at`. So a timing comparison between two templates can be tied to the clocks behind
it. Two templates stamped by the same machine share its clock, so its error largely cancels out of the difference
between them, unless the clock was stepped between them. Outside maintenance windows, the unseen steady-state window
had zero collector clock steps of 5 ms or more (99.9th percentile of consecutive 30-second changes at or below
0.26 ms); however, the rare transient steps above show that single-height timing can still be affected when a step
occurs.

Limits: across different collector machines, routine steady-state differences smaller than the two clocks' combined
error bound (median 13.2–14.5 ms, 99th percentile 15.3–16.1 ms) aren't meaningful, and rare transient steps can push
the bound to tens of milliseconds (or hundreds of milliseconds when comparing against `blocks.seen_at` during a step
on the block-arrival host). Sampling is every 30 seconds, so a brief step that begins and clears between polls would
not appear in the clock log.

### Pool clocks

[/v/pool-clocks](https://stratum.work/v/pool-clocks). Some pool software pushes its current Unix time into the
coinbase scriptSig when it builds a job; the coinbase parser takes a 4-byte pushed value within two hours of the
template's ntime as that time. Against ntime the offset is internal to the pool (its job builder's clock against the
header time it hands out); against our receive time it is the pool clock's skew against our collector's clock, plus
network latency and the time the job waited before it was sent. Pools that push no time are listed, not dropped.
Templates whose coinbase outputs pay an identified pool other than the feed's usual pool ([Share of
blocks](#share-of-blocks)) are left out of that feed's clock samples at read time and counted below the chart, so
another pool's clock isn't mixed into the feed's offset. Two
pools with the same stable offset is a hint of shared software or infrastructure, not proof. The pushed time itself
is **modelled**: it assumes a 4-byte push near ntime is the pool's clock.

## Latency adjustment

A template arrives some time after the pool sent it. The timing views can subtract an estimate of that delay (the
**Latency adjusted** setting, on by default, per view), so pools at different network distances can be compared
(**modelled**). Tested on the same template's copies received at two network distances, for most testable pools the
adjustment moved the copies closer together, but brought them within the clock error for only a few, and many pools
couldn't be tested. The stored `received_at` is never changed; the adjustment is applied when the data is shown.

The estimate (`latency_ms`) is half the connection's round-trip time as measured by the kernel (`tcp`), or by timing
Stratum requests on proxied connections (`app`); see [latency_tracking](latency_tracking.md). Halving it assumes the path
is equally fast both ways, which can't be checked from one end. What is certain is a window:

```text
received_at - round trip  <=  when the pool sent it  <=  received_at      (give or take the clock error)
```

Half the round trip is the middle of that window, so the adjusted time can be off by up to half the round trip.

Limits:

- The round trip is measured to whatever ends the connection on the pool's side, which may be a proxy rather than the
  server that builds the job.
- It is refreshed about once a minute (with an optional short warmup burst on direct connect/reconnect), not per template.
- Templates without an estimate are shown unadjusted. Turn the setting off to see arrival times exactly as recorded.
- A template shown at its first-seen time (the earliest of its exact copies on the pool's connections, see below) is
  adjusted with the estimate of the connection that received that copy, never another connection's. If that copy has
  no estimate, the template is shown unadjusted.

## Which templates belong to a height

A template's height alone doesn't make it part of that height's race. A pool's stuck feed can re-send an old job
hours later at its old height, and another chain's heights can pass through a height Bitcoin had long ago. What a
template's **receive time** does say: work for height h is received after the block at h - 1 arrives and before
the block at h arrives. So reads of the templates at a height keep only the rows received in that window, from our
stored blocks: from the arrival of the block at h - 1 to the arrival of the block at h, widened by 2 hours on each
side (a margin borrowed from the consensus limit on how far ahead a block header's time may run; not measured for
template arrival). At a height without a stored block the
nearest stored ones are used, so the window widens but never opens; at the height being mined now it is open-ended.

The window is a judgement made at read time from stored facts: nothing is moved or deleted, and the template details
page still shows every row at a height, whenever it was received.

## Several connections per pool

Each pool can be collected over more than one connection, from separate machines, so a dropped connection or a
restart doesn't leave a gap. Some pools send every connection its own job stream, so showing all of them would double
that pool's templates. The live views show one connection's stream per pool, and another connection's templates only
while that one had nothing, for example during a reconnect.

A pool's other connections often carry work the shown one doesn't: other transaction sets, and sometimes the set of a
block the pool went on to mine. So, with the table's Connections setting on (it is off by default), the height page
shows every connection's templates. Exact copies (the rule below)
are one row, wherever they arrived: a template on the second and third connection but not the first is one row too.
Each row lists the connections that received it, by letter (`a`, `b`, …: the pool's connections ordered by site and
replica, as everywhere on the site), the first to receive it first, and is shown at that first copy's time with that
connection's latency estimate. The copies agree on the transaction set and header fields, not necessarily on the
coinbase: many pools put per-connection data there (counters, timestamps, a server marker), and the row shows the
first copy's. `/api/mining-notify?height=H&connections=all` returns the same; without the parameter
it is one stream per pool.

"Had nothing" means no template from that connection in the previous 90 seconds. Some pools go longer than 90
seconds between templates, and one template often reaches our connections at different times: for many pools by more
than the clock error, for some by over 100 ms. That a quiet pool is quiet on all our connections together is
inferred, not measured. Measured over 545 blocks, all 45 filled-in templates fell during a disconnect or a restart of
the shown connection; a small rate of wrong fills can't be excluded.

A template is treated as a duplicate only when it matches exactly, with no tolerance, on its height, pool,
`prev_hash`, `merkle_branches`, `version`, `nbits` and `ntime`. An empty template has no transaction set to compare,
so two exact copies of one can be two templates built independently (for example by two of a pool's servers); first
seen takes the earliest. Nothing is deleted: every hidden template is kept and classified with the reason it was
hidden, and a pool's "first seen" time is the earliest arrival over all its exact copies: when the earliest of our
connections got it, not when the pool sent it. Our connections are at more than one site, so first seen can come
from any of them; `site_first_seen` keeps each site's own. The rules are in `db/migrations/20261116200001_one_stream_per_pool.sql`.

Some connections leave through a VPN exit in another region (`sources.kind = 'vpn'`), so the pool hands them work from
its other servers. Their templates count like any other connection's: matched against blocks, counted, listed among
every connection's templates. Their receive times include the tunnel (some 100-250 ms, with jitter), so they never
enter a timing comparison: first seen, which feed or connection was first, the lead before a block, fork lanes, races,
latency, durations, never. A VPN connection is never the shown stream or a gap fill, and its letter comes after the
feed's other connections. Whatever only VPN connections saw has no time: a feed's first template, a fork episode's
first and last template and duration ("–" on the site), a block's first-seen time. A template only VPN connections
received is still listed, marked "VPN" and after the others, and its receive time is never compared with theirs. The
rule is one function, `timing_source()` (`db/migrations/20261213000001_vpn_sources.sql`). The live stream doesn't
carry VPN connections.

With its Connections setting on (it is off by default), the realtime table also shows a pool's other connections while
they are on work of their own. Below the pool's row, a row with the connection's letter appears for each connection
whose latest template matches, exactly, no template any other connection of the pool received within 10 seconds of it
(`template_stream_lead()`). It shows only the cells that differ from the pool's row. It goes away when that
connection receives an exact copy again, when it becomes the connection the pool's row shows, or after 90 seconds
without news (`template_stream_silence()`). The 10 seconds are a wait, not a tolerance: one template reaches a pool's
connections in no fixed order, seconds apart in the tails, so a template can only be called distinct once the others
had the same moment to receive it. Without the wait, rows would appear and vanish as copies arrived. The decision is
made once on the server, as templates arrive at it (`/api/stream?connections=all`, which also sends the shown
connections' letters so the table does not depend on pre-fill to label the pool's row). The table starts from the same
decision replayed over the last few minutes of stored templates (`/api/realtime-prefill?connections=all`). Exact copies
are never shown twice. A template that matches another hidden connection's, but not the shown one's, gets no row of
its own. With Connections set to One (the default), the same server-side judgement drives a compact `+N` marker beside
the pool name via lightweight change-only summaries (`/api/stream?connections=summary`), listing which merkle steps
differ on hover and switching to Connections: All on click without streaming full extra templates by default.

## What changed between templates

The timing chart labels each template with what changed since the pool's previous template. It is a judgement made
when the data is read, from the **observed** bytes: two templates are compared field by field.

What is compared:

- **Every `mining.notify` field** except the job id. Fields are first normalised the way the collector stores them (hex
  case, `clean_jobs` truthiness), so a live template compares equal to the same template read back from history.
- **The coinbase, field by field,** from its byte map (the parser behind the template details):
  - the transaction's version, sequence, locktime and witness;
  - the scriptSig's merge-mining commitment, text tag, pushed time, other pushed data and push layout;
  - every output's value and script;
  - every OP_RETURN, including ones whose protocol isn't known. A protocol that appears twice is compared copy by copy,
    and a change of order is a change of output structure.
- **Not the scriptSig's classification.** If the scriptSig's bytes are equal, nothing in it is reported, even if the
  parser files a byte differently in the next template (for example a pushed time that leaves the window around nTime).
- **A coinbase that doesn't parse,** on either side, is compared as a whole and reported only as "other coinbase
  change". No field value is guessed.
- **Not the extranonce bytes.** They belong to our connection and the miner, not to the template. A new `extranonce1` is
  reported on its own, as a new connection session (a reconnect).

Templates are compared in each pool's own receive order (for history reads, the shown connection's receive time, not
the first-seen time of a copy). Latency-adjusted time is not used: adjusting each copy by its own latency estimate
could swap two templates the pool sent in sequence.

`clean_jobs` is false on most templates: 1–8% of each pool's templates set it, over 4 hours of production data. Every
template that sets it is marked, including two in a row. Going back to false is not a change.

When a template shows no change:

- **Not compared:** these templates are not compared; hover one to see which case it is.
  - a pool's first template since the chart started;
  - a template after templates may have been missed, until a history read covers it: the live stream skipped part
    of a burst, the page was paused or hidden, the stream reconnected, or it is the first live template after the
    history loaded at page load. Two neighbouring templates are compared only when one continuous observation saw
    both: one run of the live stream, or one history read. Two assumptions, not yet recorded facts (#312): each
    collector writes a connection's templates in receive order, so a read that has a template has every one before it;
    and the live stream has every template between the gaps it reports (under overload the collector's publisher can
    drop messages without the page knowing). A new stream connection starts with the
    templates the server's consumer received in the last 20 seconds (plus each pool's one before), so at page load
    the stream overlaps the history read, which is a few seconds behind. After a gap the page reads history again a
    few times over the next 45 seconds, which fills in what was missed and proves the rest; a gap older than that
    read covers stays unproven;
  - a template from another of our connections than the pool's previous one: some pools give each connection its own
    jobs, so the difference would be between connections;
  - a template received out of order.
- **Compared:** only when the content is identical, or when `clean_jobs` went back to false.

Over 2 hours of production templates (27,132 consecutive pairs), every pair whose content differed reported a change,
and no identical pair did. Some changes happen on almost every template and are left off the bars (hover for them):
nTime, output values, the witness commitment, the text tag, the scriptSig's pushed time and other data, and the `OCB1`
OP_RETURN. Most pools write a fresh nonce or clock value into every job; the `OCB1` output, which one pool writes after the
extranonce, changes on every job too.

The rules are in `web/utils/templateChangeDetection.ts`, tested in `web/utils/__tests__/templateChangePrecision.test.ts`.

## Who a template pays

The realtime table's Outputs cell and the template card name the pool each coinbase output pays. The name comes from
the public pool list (mempool's `pools-v2.json`, stored in `pools` and refreshed daily): an output whose address is one
of a pool's listed payout addresses shows that pool's name (**inferred**: the list is the pools' claim, as for
[blocks](#blocks)). Any other address shows in short form; outputs without an address (OP_RETURN, unparseable scripts)
show nothing. A template paying several listed pools names each, in output order. Hover for every output's full
address and value.

- **It says who is paid, not who built the template** (glossary: *pool*, *template provider*). A proxy pool's
  templates pay another pool, and show that pool's name.
- **Learned addresses.** Most blocks name their pool by coinbase tag, not by a listed address, so the list alone
  names few outputs. An address that recent blocks pay (the last 4,032, two difficulty epochs) is also named when every
  block paying it names the same pool and at least 3 of them were named by their tag (**inferred**, a provisional
  claim not yet tested: an address one pool's tagged blocks keep paying is that pool's). Hover shows how many blocks
  it was learned from. An address blocks of two pools pay, or a block naming no pool, stays unnamed: a proxy pool
  that passes on another pool's payouts, or a shared custodian, would otherwise lend one pool's name to the other.
  Blocks named by a listed address teach nothing: a pool that pays its miners in the coinbase would otherwise lend
  its name to every miner it pays.
- **Names are current.** They come from the list and recent blocks as they are now, not as they were when the
  template was received.
- **Excluded pools** ([below](#pools-excluded-from-the-live-site)) are left out of the address list served to the
  browser and never learned, nor is any address their blocks pay, so their names never label live work; their
  addresses show in short form.

The server rebuilds the list at most every 10 minutes; the browser fetches it once per page load (`/api/pool-addresses`) and labels outputs from it in memory
(`web/lib/poolAddresses.ts`).

## Home

Home shows, top to bottom: the chain of recent blocks with the [latest
changes](#latest-changes) in front of it; the [Template providers tile](#template-providers-on-home) above the [live
templates table](#the-live-templates-table); and beside both the [Forks tile](#forks-on-home). Nothing on it is
measured anew: each part reads what the sections named here describe.

### Latest changes

In front of the newest block, one line per template that changed something visible, newest on top: the feed, what
changed compared with the same feed's previous template, and how long ago we received it. The comparison is the one
in [What changed between templates](#what-changed-between-templates) (**observed** bytes, compared at read time in the
browser, from the templates the page has received):

- **Only compared templates.** A feed's first template, one after a gap in what the page received, one received on
  another of our connections, or one out of order isn't compared, and adds no line.
- **Noise left out.** The per-job changes the timing chart doesn't draw either (nTime, the reward, scriptSig nonces and
  clocks, the coinbase text, the witness commitment, OCB1) and a new session on our own connection (extranonce1: our
  connection, not the pool's work). A template whose only changes are those adds no line.
- **Short labels**: `tx` for the merkle branches (the transaction set), `parent` and `height` for a new block,
  `clean`, `version`, `auxpow`, and each merge-mined chain by a short name (`rsk`, `sys`, `coredao`, `hathor`,
  `exsat`, `stacks`, …); the full names are in the hover. Only the feeds the viewer selected are listed.

### Template providers on Home

One stacked bar per difficulty epoch since the data starts, oldest left, from the [Template
providers](#template-providers) columns (the current epoch counts its blocks so far):

- **One band per provider name.** A provider whose templates several pools pay ("X +2") and a provider named X are
  one band, X.
- **Blocks whose template we didn't collect** (pools none of our feeds pay, "not on our feeds") are drawn **hatched**
  in the band of the provider whose templates pay the pool each block paid, in that epoch, else in a band of that
  pool's own name (**inferred**: credited to the pool the block paid, not to a measured provider). Ambiguous
  multi-provider matches ("several providers"), unidentified blocks, and miner-built blocks each sit in their own
  distinct band at the top.
- **Fixed bands.** Every band with more than 1% of all blocks shown keeps its own band and colour, in one order for
  every column (most blocks over the whole history first, at the bottom); the rest is one "others" band. A pool's
  colour is fixed by its name (never orange or red, which mark the winning block and invalid work in the Forks tile)
  and the live table's share bars use the same colours.
- **Half.** A dashed line at 50%; above a column, where it changes, the fewest operators above half with its error
  band ([Who would have to cooperate](#who-would-have-to-cooperate)). Hover or tap a count for > 1/3, the top `k − 1`
  margin to 50%, and the share of blocks proven by an exact template match. Heights on the axis, dates only in the
  hovers.
- **Collection gaps (feed loss).** When a previously collected pool stops appearing on our feeds in an epoch (zero
  collected feeds paying it, at least 5 uncollected blocks in an epoch of at least 36 blocks, and either at least 10%
  of the epoch's blocks or at least 5% while widening the `> 1/2` coalition range), the counting rule stays unchanged
  — its blocks remain under "not on our feeds" and still widen the worst-case bound — and its blocks stay softly
  hatched in its own band on the chart. The chart hover names the pool and the block height since which it stopped
  appearing on our feeds (`uncollected_since`, derived from the pool's last counted height in `template_set_feeds`,
  or the epoch's first height when only epoch-level data is available), so a collection gap is not mistaken for a
  change on Bitcoin.

### Who would have to cooperate

The coalition count written above the Template providers columns (on Home and on the Template providers page) and
summarised per epoch on `/providers` and `/llms/providers`: per difficulty epoch, the fewest units that together built
strictly **more than 1/3** (`k33`: `sum × 3 > tot`) and strictly **more than 1/2** (`k50`: `sum × 2 > tot`) of the
epoch's blocks (1,008 of 2,016 is not enough; the current epoch counts its blocks so far). It reads the [Template
providers](#template-providers) columns (`web/lib/cooperate.ts`), so every view agrees:

- **Units (operator grouping, modelled).** Each template provider, with template providers whose nodes pay the same
  identified pool joined into one operator unit (transitively across every node in the epoch, excluding unidentified
  payers and renter-chosen marketplaces where the renter chooses the coinbase). Splitting one pool's feeds across two
  template providers would otherwise inflate the count. Miner-built blocks stay one unit per template creator (blocks
  past the per-epoch creator cap count one each). Blocks "not on our feeds" count as one unit per pool in the point
  count (we didn't collect their templates, so their provider is unknown), and every unidentified block and every
  ambiguous "several providers" block is a unit of its own. Joining by shared transaction sets and shared pool payouts
  is a conservative modelled unit for coalition counting; the site still never names a real-world company or owner from
  template data alone.
- **The counts and top `k − 1` margin** (**modelled**): operator units credited by the [Template providers
  rule](#template-providers) ("Which blocks count for a provider": exact transaction-set match where available, falling
  back to the pool's largest node when unmatched), largest first, at both > 1/3 (`k33`) and > 1/2 (`k50`). Whenever
  `k > 1`, the hover also reports the share of blocks held by the `k − 1` largest units and their margin below the
  threshold (in percentage points and blocks needed to strictly cross it), so a flat integer shows how close an epoch
  is to dropping by one.
- **The error band (`lo–hi`, modelled).** Two sources of uncertainty widen a point count `k` into a displayed range
  `lo–hi` (always `lo <= k <= hi`; shown as one number when `lo = hi`):
  - **Unplaced blocks.** Blocks we can't place ("not on our feeds", "several providers", "unidentified") are moved to
    the least concentrated placement (`unplacedHi`: each block its own unit) and the most concentrated (`unplacedLo`:
    all joining the largest unit, or all forming one hidden unit, whichever gives the smaller count). In a
    pre-registered check over epochs 472–483, blocks not on our feeds and unidentified blocks never moved the count at
    one half.
  - **Partially sharing operator pairs.** Distinct operators can share part of their mined work below the 80%
    template-provider bar. In a pre-registered check (epoch 485, heights 977,760–979,775), every tested pair shared
    mined transaction sets above the control ceiling (at most 2.4% across measured independent pairs in epochs 483–485)
    while none reached the bar for one builder; counting any shared sets as one decision-maker lowered that epoch's
    `k50` from 3 to 2 (a range of `2–3`). Per epoch, `web/lib/templateProviders.ts` flags any unordered pair of distinct
    operators `{X, Y}` where an operator with at least 20 credited blocks (`PARTIAL_N_MIN = 20`) had at least 5 of its
    blocks (`PARTIAL_MATCHES_MIN = 5`) whose exact non-empty transaction set was also carried by a qualifying node (≥ 5
    sets) of the other operator, with a one-sided 95% Wilson lower bound of `a / n` above 5% (`PARTIAL_SHARE_MIN =
    0.05`). Merging connected components of those pairs into one decision unit gives `partialLo`, and combining
    partially sharing merges with worst-case unplaced blocks gives `lo`. Older epochs without exact-match rows have no
    mined-block cross-matches yet (`partial_pairs` empty) and show `0%` proven coverage.
- **Proven-block coverage and proven-only sensitivity.** Every epoch column tracks how its blocks were credited:
  uniquely **proven** by an exact transaction-set match (`proven`: matching one provider group), **multi-match
  tiebreak** (`tiebreak`: matching several provider groups, resolved by the matched provider paying the block's pool),
  **pool-name fallback** (`by_name`: unmatched, empty, or not-yet-re-counted blocks credited to the pool's largest node),
  **miner-built**, and **unplaced**. Moving every non-miner block not uniquely proven (`tiebreak + by_name + unplaced`)
  to the largest unit / one hidden unit (with partially sharing pairs merged) or splitting each into its own unit gives
  the proven-only sensitivity range (`provenLo–provenHi`), reported in the hover details alongside the proven share.
  Because unmatched and tiebreak blocks can still be large, the headline range `[lo, hi]` reflects unplaced blocks and
  partially sharing pairs while every display carries the proven share right beside it.
- **Interactive coalition explorer and confirmation depth ([/v/cooperate](https://stratum.work/v/cooperate),
  modelled).** Reads the same `/api/template-providers` epoch columns and operator-unit grouping (`web/lib/cooperate.ts`
  and `web/visuals/cooperate/selectors.ts`), defaulting to the latest complete difficulty epoch (2,016 blocks; any
  complete epoch and the current epoch once it has at least 144 blocks can be selected). Picking any subset of
  operators compares their combined block share against one third and one half, highlights unselected operators that
  would individually tip the coalition strictly past half (`2 × (chosen + operator) > total`), and computes the
  minimum integer confirmations `z` needed for 99.9% payment safety (`P < 0.001`) under the Bitcoin whitepaper
  (Section 11) Poisson attacker-catchup formula:

  ```text
  P(z, q) = 1 − sum_{k=0..z} (λ^k e^(−λ) / k!) × (1 − (q / p)^(z − k)),   p = 1 − q,   λ = z × q / p
  ```

  where `q = chosen blocks / total epoch blocks` (`q <= 0` gives `0` confirmations; `q >= 0.5` gives `never`, since a
  coalition with at least half the hashrate catches up with probability 1; values near 0.5 that require more than
  10,000 confirmations are reported as `>10,000`). The confirmation count is **modelled** and explicitly rests on
  **assuming template builders also direct the hashrate** (and that epoch block share equals hashrate share): in
  practice, miners pointing at a pool or proxy could switch if a template builder attempted an attack. Unplaced blocks
  ("not on our feeds", "unidentified", "several providers") and miner-built blocks remain part of the 100% bar and are
  counted explicitly below it.

### Forks on Home

The newest fork episodes of Bitcoin's chain ([Forks](#forks): stale, invalid parent, never appeared, unknown block,
invalid coinbase; another chain's episodes are left out), newest first, as many as fit beside the table. Each row is
one height *h* (the templates' height) with the two blocks competing at *h* − 1, drawn from the height's runs
(`/api/forks/timeline`); the Forks page draws every episode the same way:

- **The two blocks.** The winner is our active chain's block at *h* − 1 (Bitcoin orange). The other is the episode's
  parent: a stale block (its pool), an invalid parent (red), a parent that never appeared or a block we never got
  (dim), with its full hash when we hold no block record of it. An invalid coinbase on our own chain has no other
  block; its invalid work is drawn red on the winner's side.
- **Thickness is share of blocks** (**modelled**: share of blocks stands in for hashrate). Each feed weighs the share
  of blocks of the pool its templates pay (the pool from [Share of blocks](#share-of-blocks)) in the fork's difficulty
  epoch (that pool's blocks in the epoch's [Template providers](#template-providers) column, the blocks of every
  provider it is in, plus its blocks whose template we didn't collect; the last 2,016 blocks where the column can't
  say), split evenly over that pool's feeds in the episode, so a pool with three feeds counts once. A feed paying no
  identified pool weighs nothing. 100% would be half the row's height: the winner's band grows up from the centre
  line, the other's down.
- **When.** A feed counts on a block from its first template on it until it switches or its lane ends (its first
  template for the next height). Empty templates are hatched in the band's colour, runs marked invalid ([Forks](#forks))
  red. Runs on any other parent (the block before, a third block) aren't drawn. Time is on a log scale shared by
  every row, from the episode's first template to the next block.
- **Marks.** Each competing block we hold a record of has a short line on its half where it arrived, and the next
  block (*h*) a full-height line with its height and pool: our node's arrival where recorded, else our feeds' first
  template on it (the hover says which; the Forks page's rule). On the right, the share of blocks building on each
  block just before the first feed moved on to the next height. A row's height (*h* − 1) links to height *h*'s Block
  page, where the templates on more than one parent are drawn.

### The live templates table

One row per **pool paid**: the feeds whose templates pay the same pool (the pool from [Share of
blocks](#share-of-blocks)) are one row, each feed a chip; a feed paying no identified pool is a row of its own. The
pool's coinbase text tags (as the pools write them, from the byte map) follow its name. Sorted by share of blocks, or
by the newest template (the viewer's choice, kept in the browser). A feed whose latest template's coinbase outputs pay
an identified pool other than its usual pool (neither unidentified nor NiceHash) is left out of its live row at read
time and noted below the table, so another pool's coinbase tag, fees and transaction set aren't attributed to the
feed's usual pool; stored templates are unchanged.

The **updated** column shows the time since the row's newest template arrived at our collectors (**observed** receive
time, without latency adjustment, matching [latest changes](#latest-changes)). When a row has received no template for
3 minutes (chosen above slower pools' normal refresh cadence), its age turns amber; on a multi-feed row whose newest
feed is fresh while another feed has been quiet for 3 minutes, an amber dot marks the cell and the hover names the
oldest feed's age.

### Transactions in a template

A template doesn't say how many transactions it holds. Its merkle branches bound the count: with *b* branches the
merkle tree has more than 2^(b−1) and at most 2^b leaves, so the template holds 2^(b−1)+1 to 2^b transactions, the
coinbase included (**observed** bound, exact count unknown). A template's details on the Block page (a row of its
list, opened) show the upper bound, "≤ 4,096 tx" for 12 branches; hover for the range. No branches means an empty template: the coinbase alone.

### Transaction set colour

A transaction set is a template's exact merkle branches, as [above](#template-providers): the same branches, the same
transactions in the same order. A colour marks a set that two or more feeds' latest templates for the current height
carry right now (**observed**, exact match; a pool's other connections count for that pool): chips in one colour carry
exactly the same set, and two different colours are always two different sets. The colours come from a fixed palette
of six, chosen so that every pair stays apart in both themes (under common colour blindness some pairs come closer, so
the hover is the second cue); a set keeps its colour while it stays shared, and a colour freed by a set that is gone
is reused last. A set only one feed carries gets a neutral mark, as does a shared set past the six. Colours carry no
meaning across heights or visits. A feed still on the previous height, or with an empty template, has no set to
compare.

That feeds received the same set **right now** says nothing on its own about a shared template provider: the
[provider](#template-providers) rule needs most of a feed's sets over a difficulty epoch.

### Share of blocks

A feed's templates and blocks are joined by what the feed's templates pay: the pool its templates paid in the most
transaction sets over its current dated period in the last 2,016 blocks of our active chain (the backend's per-height
counts, each template's pool identified like a block's: its output addresses, else its coinbase tags, as in
[Blocks](#blocks)), and that pool's blocks in the same 2,016 (**inferred**: both rest on that identification). On Home
a row is that pool, so a proxy pool's feeds sit in the row of the pool they pay; on the Block page it weighs each feed
in the timeline's band. A feed whose templates pay no identified pool, or with no counted sets yet, shows "–". The
column's hover gives the coverage: blocks of pools none of our feeds pay, and of unidentified pools. Read once per 5
minutes on the server (`/api/feed-shares`); excluded pools' feeds are left out of the answer (and excluded pool names
redacted from episode lists) but still count as collecting the non-foreign pools they pay.

- **Leaving out rows paying another pool (read time).** A feed can temporarily receive templates whose coinbase pays a
  different pool than the feed's usual one, for hours or days at a time. Stored data is never changed: at read time
  (`web/lib/foreignCoinbase.ts`), each feed's usual pool is dated per difficulty epoch (2,016 blocks). When a trailing
  2,016-block window starts mid-epoch, the earlier heights of that boundary epoch are included in its baseline so a
  short left-edge slice keeps its full-epoch usual pool rather than inheriting the following epoch's. A partial epoch
  with fewer than 144 counted heights for that feed inherits the nearest established epoch's usual pool; if no epoch
  for a sparse feed reaches 144 counted heights, the filter stays conservative and leaves out no rows. Because a feed's
  usual pool can change legitimately (for example, a proxy pool switching upstream), a clean prefix or suffix of at
  least 144 counted heights (~1 day) in which another identified pool accounts for at least 95% of identified sets and
  the previous usual pool under 1% updates the feed's dated usual pool from the switch height onward rather than
  dropping the feed's work. Rows paying an identified pool other than the height's usual pool are left out of the
  feed's `paid_fraction` and collected-pool set; unidentified rows (`pool_id` null) and NiceHash (where the hashrate
  renter chooses the coinbase) are never treated as foreign, nor is a feed whose usual pool is unidentified or
  NiceHash. Excluded set counts (`foreign_sets`) and height-run episodes (`foreign_episodes`) are returned in
  `/api/feed-shares` (with excluded pool names redacted from both `pool` and `foreign_episodes`) and surfaced in hovers
  so nothing is dropped silently.

### Fees in a template

A row's fees are what its template's coinbase pays minus the block subsidy at the template's height (**observed**
outputs, the subsidy by the halving schedule): the fees the template would collect, the highest of the row's feeds,
in BTC with four decimals. When they rise, the rise shows beside them for a moment.

### Reported hashrate on Home

Off by default; the table's options turn it on (kept in the browser). Per row, the hashrate its feeds' pools
**report** about themselves ([Reported hashrate](#reported-hashrate): a claim, not measured here) over the last 7 days
in 3-hour averages, as a small line and today's EH/s, summed over the row's feeds that have a report (the hover names
the ones without). Feeds are matched to the statistics site's pools by the pool's website as the site lists it, in a
checked-in map (`web/lib/reportedHashrate.ts`); a feed not in it has no report. It is its own column and never mixed
into shares (`/api/reported-hashrate`, read once an hour on the server).

## The Block page

`/height/H` shows one block height. Its numbers are the [height digest](#height-digest)'s,
counted over every connection of each feed from the templates received inside the height's window, and the height's
stored templates; nothing new is measured. Top to bottom: the chain around H (the selected block outlined), the block's
heading, the timeline beside the block's facts and the template that became it, findings, the block's coinbase, and every
template.

- **Templates over H (the timeline):** from the earliest *reliable* feed's first template for H (the zero) to the
  block reaching our node (using the site's one block-arrival rule in [Blocks](#blocks): `seen_at` recorded live,
  `seen_via = 'zmq'` or pre-18 November 2026 `seen_via` NULL, never `seen_via = 'reconcile'`), on a log time axis (the
  [Forks tile](#forks-on-home)'s). One row per reliable feed, by first
  template: a hollow dot at its first template when that was empty (the coinbase alone), a soft grey bar while it sent
  only empty templates, a solid dot at its first template with transactions, then a faint line to the block. An orange
  diamond marks where a feed first received the block's transaction set (**verified**, as below). The time at the right
  of a row is its first template after the zero. All **observed** receive times, not latency adjusted; the zero and the
  feeds' marks are our collectors' clocks, the block line our node's ([Clocks](#clocks): differences of tens of ms
  between them aren't meaningful). A feed is reliable when we also hold a template from it at H − 1, so our collector
  was connected before H began; any other feed's first template is only an upper bound, so it is named under the
  timeline and not placed, as are feeds only VPN connections received templates from (no comparable time) and usual
  feeds that sent nothing (a gap in our collection looks the same). Why a pool sends empty work first is not
  established by our data.
- **The band over the timeline:** at each moment, the share of blocks of the feeds building with transactions (solid
  Bitcoin orange) and of those still on empty templates (dim orange). Each feed weighs the share of blocks of the pool
  its templates pay in H's difficulty epoch, split evenly over that pool's feeds on the timeline, by the
  [Forks tile](#forks-on-home)'s rule (**modelled**: share of blocks stands in for hashrate). A feed counts from its
  first template; a feed that built only on another parent than the active chain's block at H − 1 is left out (one on
  both is counted from its first template: the digest can't split its time between them).
- **Block:** the block's pool (**inferred** from its coinbase, and by what: an output address or a tag), transactions,
  size, weight, time after H − 1 (between the two blocks reaching our node), its place in the difficulty epoch and its
  hash.
- **The template that became the block:** the feeds whose stored templates carried exactly its transaction set
  (**verified**, as in [Blocks](#blocks)); the large figure is how long before the block reached our node the first of
  them received the set (as received, like the timeline), with each feed's connections and how the block's coinbase
  fits its template, and the block's template provider as in [A block's template
  provider](#a-blocks-template-provider). Without a match: why (not checked yet, an empty block, no stored template)
  and the closest sets. When a stale block is also recorded at H, its match and template provider appear below it in
  the same card (or "header only" when only the stale header is stored and its transactions are unavailable).
- **Findings** (shown only when there is one): the block's stored findings, templates on more than one parent, rare
  mid-height template changes on one connection (coinbase tag, non-OP_RETURN payout outputs, or block header version
  outside BIP320 rolling bits; **observed**, deduplicated per feed), and the digest's departures from the 20 heights
  before (**modelled** thresholds, as in the [height digest](#height-digest)), each in one line.
- **Coinbase:** the block's own coinbase transaction, decoded from its bytes as stored (`/api/block-coinbase`; the
  stored copy is witness-stripped, and a mined block's coinbase is public, so nothing is masked). Its txid (hashed from
  the bytes and checked against the stored one), version, locktime, the input (null prevout, sequence) and its
  scriptSig as a byte map with the template detail's parser: the BIP34 height, the pool's text, a pushed time, an
  AuxPoW merge-mining commitment (`fabe6d6d`: root, tree size, nonce, and the slot each known chain would take if it
  is in the tree: the coinbase alone can't say which chains are), other pushes as hex. Where the extranonce sits isn't
  in the bytes: it is **observed** when a stored template's coinbase1 and coinbase2 frame the coinbase byte for byte,
  **inferred** from the lengths of a matched template whose coinbase has the same layout, else not shown. With a
  witness commitment output, BIP141 requires exactly one 32-byte witness item, so the wtxid (all zeros for any
  coinbase), the marker and flag and the full size, vsize and weight follow from it; the 32 bytes themselves aren't
  stored. Every output: value, script type, address, the pool it pays ([Who a template pays](#who-a-template-pays)),
  and OP_RETURN data decoded per protocol (witness commitment, RSK, CoreDAO, exSat, Syscoin, Hathor, Stacks, Omni,
  Runestone, OCB1; anything else as hex with its leading text). Then the total, the subsidy at H, and their
  difference: the fees **the coinbase claims** (it may claim less than the block's fees, never more). The raw bytes are
  collapsed, with a copy button.
- **Templates on more than one parent** (only at such a height), linked to the height on [Forks](#forks): one row per
  feed that worked at H, from the height's runs (`/api/forks/timeline`, as on the Forks page), on the timeline's axis
  (its zero and end; a run before the zero starts at it). Each run is coloured by the parent it built on: the active
  chain's block at H − 1 Bitcoin orange, a stale block grey, an invalid parent or invalid work red, another unknown
  parent dim, the block before (going back) dimmer. A run of empty templates is the same colour, soft; one with
  transactions solid. Lines mark where the competing blocks at H − 1 and the block at H reached our node, else our
  feeds' first template on them (labelled "first built on"; the Forks page's rule). All feeds are shown.
- **Templates for H (the raw list):** every stored template for H, one row each, oldest first as received: no grouping
  and no rollups. Per row its receive time (UTC, ms), the feed, the connections that
  received an exact copy (with every connection read), prev_hash (display order), version, nbits, ntime (hex as sent,
  decoded on hover), clean_jobs, the coinbase's outputs added up (all of them, not minus the subsidy), its text tags,
  the number of merkle branches and the transaction set: a colour when two or more feeds sent the identical non-empty
  set at H ([Transaction set colour](#transaction-set-colour), over the height's templates), else an empty box, with
  its first merkle branch. A ◆ marks the templates carrying exactly the block's transaction set. The options pick every
  template, each feed's first, or each feed's last received before the block reached our node, and every connection's
  templates; the Feeds filter applies. No share of blocks (that is today's, not the block's) and no transaction-count
  estimate.

## Pools excluded from the live site

A pool can be excluded from the live site (`POOL_BLACKLIST`): its live work is not served. That is the realtime stream,
the realtime pre-fill, every template above our tip (the work being handed out right now) on any route, and the
height page's template table at any height (each template in full, as the realtime table shows them). Its history is:
at heights at or below our tip, every analysis view includes it like any other pool (the height page's first seen and
fork timeline, Forks, template providers, the blocks it mined, stale blocks). The boundary is per template
height against our tip (`filterBlacklistedAboveTip`, `web/lib/poolBlacklist.ts`); while the tip is unknown,
the pool is left out of every height (fail closed). The web's Postgres tests check it over every API route
(`pgExclusionInvariant.test.ts`): no live work of an excluded pool in any response, and every place its history appears
listed with its reason.

## Blocks

A block's seen time (`blocks.seen_at`) is when our Bitcoin node announced it to the backend, taken the moment the ZMQ
announcement arrived (**observed**, `seen_via = 'zmq'`).

- A block our node didn't announce, but which was found later when the stored chain was checked against the node's
  (after a reorganisation or an outage), is marked `seen_via = 'reconcile'`. Its time is only when it was found.
- Blocks loaded from older history, or filled in later, have no seen time.
- The block stored as "the block at a height" must be the one on our node's active chain. Recent heights are checked
  after every block; every height in the stored history is checked once a day, because a history backfill can carry
  a block that lost a race (it was briefly the tip where it was recorded) while the active chain's block is missing. A block that
  replaces such a block is stored without a seen time: it was found long after it arrived, so the detection time
  would pass for an arrival time. The replaced block stays stored and is marked stale, not deleted.
- A seen time with `seen_via` NULL (blocks before 18 November 2026) was taken when the block had been processed and
  saved, about 1 s after it arrived (median 0.84 s in one sample), so it runs late by about that much.
- Every view that places a block's arrival — the height digest, the Block page timeline and raw list, the matched
  template's lead, and the fork timelines — applies this one rule (`seen_at` present and `seen_via` not `'reconcile'`).
  Fork timelines fall back to the first template built on a block (labelled "first built on") when no live arrival was
  recorded.

A block's header time is set by the miner and can be minutes off, so it isn't used as an arrival time.

A block's mining pool is identified when the block is stored, from its coinbase against the public pool list of that
time (**inferred**: a pool's addresses and tags are its claim, not proof). The name stays as identified: a later list
that renames a pool, or moves an address to another pool, doesn't rewrite it, because the name is the attribution at
the time. Only a block still "Unknown" is filled in when a newer list identifies it (for example a pool tag added to
the list later).

A block's header facts (transaction count, size, weight, version, merkle root, bits, nonce, difficulty) are what our
Bitcoin node reports for it (**observed**): from the full block when the backend stores it, or, for blocks stored
before these were recorded, from the node's block header. A header has no size or weight, so those stay empty for
older blocks whose full data the node no longer keeps.

To link a block to the work it was built from, the backend also stores the block's coinbase merkle path (the same
shape as a template's `merkle_branches`), its coinbase txid and its coinbase transaction. Blocks stored before these
were recorded get them from the node, which prunes old blocks; a pruned block can be downloaded again from peers
(`getblockfrompeer`) and checked the same way. Peers don't serve stale blocks, so a pruned stale block is not asked
for; its data comes from the public stale-blocks dataset (see [Blocks](#blocks)) when it has the block, after the
block's header hashes to the stored block hash and the same two checks pass. Blocks not filled yet have none of them, or only the path and txid. All of these are self-checked against the node's data before they are stored: the path must hash the
coinbase txid to the block's merkle root, and the coinbase must hash to its txid. `block_template_matches(h_from, h_to)`
compares them with the stored templates at read time:

- **Full match (verified):** every branch equal. The template carried exactly the block's transactions, in order.
  It identifies the job's transaction set, not who mined it: pools that build from the same mempool in the same way
  can send identical sets, so every matching pool is listed next to the block's own identification.
- **Coinbase checks:** whether the block's coinbase starts with the template's `coinbase1` and ends with its
  `coinbase2`, and whether the bytes between them are exactly the template's extranonce length (the pool's own
  coinbase layout). Many pools put per-connection bytes into the coinbase, so these mark how close the match is
  rather than being required.
- **Partial match (match depth k):** the first k branches agree, so the first 2^k - 1 transactions after the
  coinbase are identical; a similarity, not proof.
- An empty block has no branches, so every empty template "matches" it: that proves nothing. A block without a
  stored path is unknown, and one whose path no stored template shares had its job never sent to our connections (or
  sent after the last one we stored).

The Block page's **Template that became the block** (`/api/block-template-matches`) shows this per block. **Verified** lists every
connection that received a job with exactly the block's transaction set, with its first receive time and how its
coinbase fits: *coinbase* (both brackets), *layout* (only the length between them) or *set only*. Next to it is the
block's own identification, since a match doesn't say who mined it. Without a match, the page says so, and gives how
many leading transactions the closest stored set shared. An empty block, or one without a stored path, is shown as
such, never as a match.

**Stale-block template matching.** Whenever the full stale block is available — downloaded by our node (`getblock`) or
carried as a `.bin` file in the public stale-blocks dataset — the backend also stores the stale block's `merkle_branches`,
`coinbase_txid` and `coinbase_tx` on `stale_blocks`, verified by the exact same two self-checks (branches fold to the
stored merkle root; witness-stripped coinbase hashes to its txid). `stale_block_template_matches(h_from, h_to)` matches
currently-stale blocks (`reorged_in_at IS NULL`) against stored templates by the exact same match rule as
`block_template_matches()` — kept in a separate function so active-chain block counts and pool shares never
double-count stale blocks. Each competing block's template provider is credited from its matched templates' `(feed,
pool paid)` nodes ([A block's template provider](#a-blocks-template-provider)). Stale blocks stored as headers only
(`full_block` false, no stored merkle path) have no transaction list to check and are shown as **header only**, never
as unmatched or credited to a provider. Both the Forks page and the Block page show the builder of both the winning
block and any recorded stale block in a race.

Stale blocks (blocks that lost a race, `stale_blocks`) are known two ways, and each row records which
(`header_source`):

- **From our node** (`node`, **observed**): every branch our node's `getchaintips` reports besides the active chain,
  walked back to where it forks, with the node's header for each block and, when the node downloaded it, the full
  block. A block our node had as its tip until a reorganisation is marked `was_active` and linked to the reorg.
- **From the public stale-blocks dataset** (`bitcoin-data/stale-blocks`, **verified**): blocks our node never had,
  because they lost before reaching it or are older than stale-block tracking, can still be found through the templates:
  pools built on them. A previous block we don't know is stored only when the public dataset has it and it passes the
  checks below. Raw pool count alone doesn't prove an unknown parent was an accepted Bitcoin block: feeds can share a
  template provider, send invalid parents, or build empty templates on a header that never appeared, and other chains'
  blocks can carry many leading zero hex digits while using non-Bitcoin `nbits`. A parent the dataset doesn't have is
  only reported as an unrecorded-block candidate (`unrecorded_not_in_dataset`, with the `>= 2`-pool subset in
  `multi_pool_not_in_dataset`) when every check passes in order: the templates' dominant `nbits` equal the active
  chain's `bits` (at height − 1, or at the height itself on a 2,016-block retarget), the parent hash meets the exact
  compact proof-of-work target (`hash <= target(bits) <= 0x1d00ffff`, never a leading-zero prefix check), the episode
  does not match the [never-appeared](#forks) signature (only empty templates, a 10-second head start on any rival
  block, and at least one feed returning to height − 1 on the block before), and either at least two independent
  template providers (by the epoch's transaction-set grouping) built on it or at least one template carried
  transactions (non-empty); it is never stored without a validated header from the dataset. The [stale-blocks dataset](https://github.com/bitcoin-data/stale-blocks)
  (public domain, CC0; [doi:10.5281/zenodo.22667157](https://doi.org/10.5281/zenodo.22667157)) collects stale
  headers and blocks observed on the Bitcoin network. Its headers are proven here by commitment: the templates name
  the block's hash, and the header must hash to it. A header from it is stored only if every check passes: it
  hashes to the dataset's hash and to the hash the templates built on; the hash meets the proof of work its `bits`
  claim, within Bitcoin's limit, and those `bits` equal the active chain's block's at the same height (where we have them); it
  builds on the active chain's block at the height below; its height is the templates' height minus one; and the
  active chain's block at that height is a different block. A full block from the dataset must parse exactly, carry that header, and its
  transactions must hash to the header's merkle root; its coinbase, size, weight and pool are then filled like our
  node's. A parent seen from only one pool is treated the same way. Such a
  row has status `not-in-node` (no status of our node applies), is never `was_active`, and its `first_seen` is the
  earliest template built on it: when we first had evidence of the block. A block that no collected pool built on
  leaves nothing in the templates, so the dataset is then the only source: every dataset block at a height we cover
  that we don't know is checked the same way, except that no template names its hash; its proof is its work (a
  header that meets the active chain's difficulty and builds on the active chain's block below can only come from
  mining a block). It is stored with no `first_seen`, since we have no time of our own for it, and so is a block only
  VPN connections built on. A block whose parent is itself a stale block (a branch two or more blocks deep) fails
  the parent check and is not stored yet. A dataset entry that fails a check is reported and not stored. The import is repeated
  regularly over every height we cover, since the dataset can list a block days or weeks after it happened. The importer is `backend/stale_import.py`; every candidate and every rejection is in its
  summary.

## Forks

Some pools serve other chains (for example Bitcoin Cash) on the same connections. The collector stores every template
it receives in `templates`, without judging which chain it belongs to. That judgement is made when templates are read,
from stored facts only: whether a template's previous block hash is one of our stored blocks, and whether it arrived
within its height's time window (derived from when the blocks at that height and the one below arrived). So another
chain's template, or an old job re-sent long after its block, isn't shown as a current Bitcoin template, and the
judgement corrects itself when the stored facts improve, for example when a missing block is filled in
([design](design/one-templates-table.md)). A judgement made at receipt, against our node's tip at that moment, would
be wrong whenever that tip was stale, and would stay wrong.

The Forks summary (`/api/forks`) groups every template built on a parent other than the active chain's block — over
the last 6 or 26 difficulty epochs (12,096 or 52,416 blocks) or all history — by that parent into **episodes**: one
parent, the height its
templates build, the pools that built on it and on which of their connections (labelled a, b, … in each pool's (site,
replica) order, so a letter always names the same connection), when the first and last template arrived, and how many
templates (a template seen on several of a pool's connections counts once, and only as an exact copy). A parent is
either a **stale block we recorded** (in `stale_blocks` and not reorged back in; kind `stale`, a fact) or **no block
we know** (neither in `blocks` nor in `stale_blocks`; its kind is inferred, below).

Templates on a recorded stale block are counted per block: the templates at its height + 1 whose previous block is
that block and that arrived inside that height's time window, de-duplicated like the rest (their merge-mining template share
isn't counted: it would mean reading every coinbase). The backend keeps these counts in `stale_parent_pools`, the
twin of the unknown parents' summary below (`backend/stale_parents.py`): one row per stale block and pool, counted
facts only, recomputed whole from the stored templates (never added to) for every stale block whose height window
overlaps the last hours (new templates can only arrive inside it, and its window moves when blocks at its heights
arrive) or that has no row yet (a block recorded since, also from the public dataset or by the active-chain check);
`python -m stale_parents --backfill` recomputes every stale block, also after a block stored late at an old height
(the gap fill) has moved an old window. Whether a block is still stale
is checked each time the page is read, so a block reorged back in drops out with no cleanup. The web's Postgres tests
compare the table field for field with the direct read of templates, which the page uses while the table is empty.
Its episode shows the block's height, how its header reached us and, when identified, its miner (also when that pool
is excluded from the site: which pool mined a block is history, not realtime work).

Counting that per request would mean reading months of templates (all history takes about a minute), so the backend
keeps a summary, `unknown_parent_pools`: one row per unknown parent and pool with **counted facts only**, the
de-duplicated template count, the first and last receive time, how many carry a merge-mining commitment, which
connections received them, and the templates per height and per `nbits`. It never stores a kind or any other
judgement. Whether a parent is still unknown is checked each time the table is read, so a parent that is later
recorded as a block or a stale block (for example from the public stale-blocks dataset) drops out of the page with no
cleanup, while its row stays as true as the templates it counts. Each row is recomputed from all of the parent's
stored templates, never added to, so it can always be checked against `templates`; the web's Postgres tests compare
it field for field with a direct read of the templates.

After each new block (once the block is stored) the backend recomputes every unknown parent of the last two hours'
templates, starting where its previous run ended if that was longer ago, and once over the last seven days after
the startup sync (`backend/unknown_parents.py`). Each parent is read whole: the read covers the heights and receive
times of its templates seen now plus those already in the table, an hour wider, so a parent that lasts longer than
two hours is meant to keep all its templates. History before that, or after a longer outage, comes from the backfill
(`python -m unknown_parents --backfill`, in 7-day chunks). The ranges are counted in Bitcoin time, in blocks below
our tip (the highest active-chain block), not in days: an episode is in a range when its last template arrived at or
after the active-chain block N blocks below the tip did (`coalesce(seen_at, block_time)`); it is shown with all its
templates even if it began before the range. The strip above the list is in block heights too. Another chain's templates
carry that chain's heights, so an episode is placed by our tip when its first and last templates arrived (the
heights being mined then), read per episode as `tip_at_first` and `tip_at_last`; dates are only shown on hover.
While the table is empty, the default view reads templates directly, over the last 90 days.

What each unknown parent is gets **inferred** when the page is read, never stored, from these facts
(`web/lib/parentKind.ts`):

- **Bitcoin's difficulty**: whether the templates' `nbits` equal the `bits` of our active-chain block at height − 1
  (at a difficulty retarget height, the block at the height itself, since the template's target is the new
  period's). Unknown when we store no Bitcoin block there.
- **Distance from our tip**: height − 1 minus the highest active-chain block that had reached us by the first template.
- **Proof of work**: the parent hash, read as a 256-bit number, is at or below the exact compact target encoded by
  Bitcoin's `bits` at height − 1 (or by the templates' own `nbits` when no Bitcoin block is stored there), within
  mainnet's proof-of-work limit (`0x1d00ffff`), rather than a leading-zero prefix check.

The rules, in order:

1. **Another chain**: the difficulty isn't Bitcoin's, or it is unknown and the height is more than one block from our
   tip. This comes before the proof-of-work check on purpose: another chain's block at a lower difficulty fails
   Bitcoin's target, and would otherwise look like an invalid Bitcoin parent.
2. **Unrecorded block**: Bitcoin's difficulty (or unknown difficulty right at our tip) and the hash meets the
   target. Work at Bitcoin's target can't be faked, so this is a block hash with Bitcoin-level work that our node
   never recorded. Nothing more is shown: neither a rival block nor whether it was valid. It may have lost a race, or
   never reached the network (rule 3 picks out the ones whose own height shows that no pool's node accepted them). It can also be a block mined
   seconds before the page was computed, before we stored it: the page is recomputed every 5 minutes, so such an
   episode stays listed until then. Once its header is imported from the public stale-blocks dataset (see
   [Blocks](#blocks)) the parent is a recorded stale block and the episode's kind becomes `stale`.
3. **Never appeared**: an unrecorded block whose own height shows that no pool's node accepted it. All of these hold,
   read from the height's timeline (`web/lib/forkStatus.ts` `neverAppeared`):
   - **no rival yet**: the first template on it came at least 10 seconds before the first on any other block at that
     height (our active-chain block, a stale block or another unrecorded block), so a pool leaving it wasn't moving to
     a rival;
   - **only empty templates**: every template on it, from every pool, has no transactions. A node that accepted a
     block builds templates with transactions on it within seconds;
   - **a pool went back**: at least one pool then sent work on the block before it again, which a node never does
     after accepting a block.

   Its header went round (pools can start on a new block's header before their node has the block), but the block
   itself was never accepted: it was invalid, or never sent. Which of the two isn't known, since we never have the
   block. Proof of work alone shows that the header's work was done, not that the block was valid.
4. **Invalid parent**: Bitcoin's difficulty (or unknown difficulty at our tip), but the hash misses the target: not a
   valid block at all.
5. **Undetermined**: no stored block to compare with at all.

An episode that began before our first stored block (collection started part-way through that height) has no tip and
no stored block to compare with. It is left out of the page and counted in the API response (`before_first_block`).

**Races** (`/api/forks?view=strip`, `/llms/forks`). A race is counted once per fork point, not once per
block, so a branch two blocks deep is one race. Episodes are joined into one race only on a recorded fact: a recorded
stale block whose parent is another episode's recorded stale block, or two recorded stale blocks at one height with
the same parent. Nothing is joined on heights or times alone, so the next block of a branch we never recorded (its
parent unknown to us) stays a race of its own. Every other episode is a race of its own. Only races our
feeds built on are counted: a stale block that no feed of ours built on isn't in it (see [Blocks](#blocks) for the public list).

**A height's fork timeline** (`/api/forks/timeline`, `web/lib/forkLanes.ts`) returns every feed's templates at that
height as runs on each parent, with the arrival time of each block at height − 1 and at the height. Where no live
arrival was recorded (blocks from before the node's arrival times were, and a stale block known only from the
stale-block records, whose time is when it was first recorded), timelines fall back to where our feeds first built on
the block: its first template as a parent, at the height for a block at height − 1 and at the next height for a block
at the height. Not the header time: the miner sets it, and it can be minutes off (at 971,187 it was 89 s after our
feeds were already building on the block).
The read is thin: one stream per pool (the de-duplicated templates), as runs, each starting where a pool's
parent changes, its work turns invalid or valid, or its templates turn empty or full. An **empty template** (no
merkle branches: the coinbase only) is a fact about the template, not about the block it builds on, so it says
nothing about why the pool sent it. The read covers the height's time window widened to the height's episodes, since
a feed can stay on a losing parent for hours. Each pool's last run ends when that pool first worked on the next
height, or at its own last template when we saw none there: silence isn't drawn as work.

**Going back to the block before.** A pool's run on a parent at the height normally lasts until its next template
at the height, so a pool that builds on a block at height − 1 and then returns to work at height − 1 itself, on the
block before (the active chain's block at height − 2), would look as if it stayed. The row also reads, for each pool, the
templates at height − 1 on that block that one of its connections sent right after a template of its own at the
height: a fact per connection, from the raw templates, since the de-duplicated stream takes each template's first
copy across connections and a connection still sending its last height − 1 jobs while another has moved on would
look like a return. One connection per pool, the one the de-duplicated stream ranks first, so the return is drawn on
the same stream as the rest of the lane; it is a neutral grey run, not hatched (it isn't a parent at the height),
and lasts until the pool's next template at the height. The read stays between that connection's first and last
template at the height, inside the row's window, at most 5,000 rows, so a stuck feed re-sending an old job after it
moved on isn't read. Without a stored active-chain block at height − 2 there is no such read. The row then says how many of
the pools that built on a parent other than the active chain's block went back to the block before. The block before is the
active chain's block at height − 2, not read from the parent's header (we have none for a block we never recorded).

**A soft fork's chain isn't shown.** A deployment with a mandatory-signalling window (`web/lib/softForks.ts`; BIP-110:
version bit 4, blocks 961,632 to 963,647) makes a node that enforces it reject every block in the window that doesn't
signal, so its chain can split from Bitcoin's (BIP-110's did at 961,632). Work on that chain isn't a race on Bitcoin's
chain, so the Forks page leaves it out and the summary counts it (`soft_fork_chains`). An episode is left out when its
parent is a block at height − 1 inside the window, the active chain's block there doesn't signal, and every template on the
parent signals. All three are recorded facts; nothing about the parent block itself needs to be known (at 961,634 it's
a block we never recorded).

**Invalid coinbase**: the backend's analysis flags a block whose height had templates paying more than the subsidy
with no transactions to pay fees from, or any template (empty or non-empty) whose coinbase has an output below 0
(signed 64-bit) or above 21 million BTC (`MAX_MONEY`), or whose outputs total more than 21 million BTC
(`invalid_coinbase_no_merkle` in `blocks.analysis`, one entry per template).
Each episode at that height that was at our tip (within one block of it, and not another chain's) carries it as a
badge: the pools and what they paid against the subsidy. A finding at a height where nothing forked is a row of its
own (kind `invalid_coinbase`), so no finding is lost. A pool excluded from the live site is in the badge too: a finding
on a block of the active chain is history.
The page's "Invalid" filter takes all invalid work, work that could never make a valid block: invalid parents and
invalid coinbases. On a row's timeline a template is marked invalid only where the finding names its pool at that
height, by the finding's own rule: empty and paying more than the subsidy, or any template (empty or non-empty) with an
output below 0 (signed 64-bit) or above 21 million BTC (`MAX_MONEY`) or outputs totalling more than 21 million BTC,
reassembled with the stored extranonce2 length or the one other length that parses. So the marks agree with the
finding, on whichever block the work was (it can be the block that stayed).

**Providers per episode** (**modelled**; in the API's `providers`; the Forks page counts them per parent from the
same epoch grouping). Several pools on one parent can be one template provider sending the same
work under different names, or several independent ones reacting to the same thing at once. Each episode counts the
[template providers](#template-providers) among its pools, with the template providers of the difficulty epoch our tip was in
when its first template arrived (not the templates' height, which for another chain is that chain's): the 80% rule
on identical transaction sets in that epoch. A pool's provider is that of its node with the most sets; a pool with
fewer than 5 sets in the epoch, or none, has an unknown provider and isn't counted as one. An epoch with no counted
heights gives no count, never another epoch's: older episodes have none until the history is counted. Like the
providers themselves, a shared provider says the pools received the same work, not that they share an owner.

**Pools excluded from the live site** follow the [site-wide rule](#pools-excluded-from-the-live-site): an excluded pool's
work at or below our tip is shown like any other pool's (its tiles, its lanes, its templates in a row's evidence, its
offenders in a finding, its template provider), and its templates above our tip are left out of every Forks read (the
next height's, while a race at the tip is still open). Forks fails closed in one more case: an excluded pool is always
left out of another chain's work, whose heights aren't Bitcoin's. The tip used is the one the summary was read at (at
most five minutes old): never ahead of ours, so it can only leave out more.

**The Forks page.** `/forks` lists every fork episode of Bitcoin's chain we hold
(all history), newest first, one row per height, each drawn exactly as on Home ([Forks on Home](#forks-on-home): the
two competing blocks, the share of blocks building on each over time, the next block), on one time axis shared by
the rows; nothing new is measured or inferred. Rows are shown twenty at a time, and a row's runs are read when it is
shown. The filters are the episode kinds (race, unrecorded block, never appeared, invalid, undetermined; an invalid
parent and an invalid coinbase on our own chain share "Invalid"): a height is listed when any of its episodes is of a
chosen kind, and its row draws all of them. The Forks heading and each Bitcoin filter count Bitcoin **heights**
(matching the rows shown; a height with two kinds counts in both, and the hover states the episode count when it
differs). Another chain's episodes have no blocks of ours to compete with, so they are off by default, counted
separately as **episodes**, and, when chosen, listed one line each (height on that chain, pools, how long, the parent hash).
A short link to an episode (`/forks/<height>`, `/forks/<height>/<kind>`) opens the page at its row, marked; the
height's Block page has the templates on more than one parent and the findings.

## Template providers

The Template providers page (`/providers`, "Who builds the templates") groups our feeds by **template provider**:
whatever chooses the transactions. A pool brand doesn't say who that is. Several feeds can carry identical transaction sets, built by one
template provider and sent under different names. When that provider has a problem, every feed it serves has it at
about the same time.

**What is counted** (**observed**, by the backend, `template_set_*`). A height is counted once its receive window has
closed, two hours after its block, so no template for it can still arrive. Its non-empty templates are counted if they
arrived in the window ([Which templates belong to a height](#which-templates-belong-to-a-height)) and build on the
Bitcoin block at h − 1 that we know. Templates for other chains and work on parents we never recorded are not counted.

- **Node.** A template belongs to a node: its feed, plus the pool its coinbase pays or names. The pool is identified
  as a block's is: the first pool in the pool list that owns any of the coinbase's output addresses, then its
  scriptSig against the pools' tags ([Blocks](#blocks)). A coinbase that matches no pool, or doesn't parse, is an unidentified
  node, named by its feed.
- **Transaction set.** A set is the template's merkle branches, compared exactly (`sha256` of the bytes, not stored).
- **Counts.** Per height, each node gets its distinct sets, templates, and whether any of its counted templates
  carried exactly the active chain block's non-empty transaction set (`matched_block`). Each pair of nodes gets the
  sets both received.
- **Connections.** A feed's connections count as one feed.
- **Unit.** A set at one height is a different unit from the same set at another, so counts add up exactly over any
  range of heights.
- **Empty templates are never counted.** Every pool sends the same empty set right after a block, so they would match
  anything.
- **Known limits.**
  - A pool is identified when the height is counted, so a later change to the pool list needs a backfill run.
  - History is counted in the background, downward from the newest counted height, one chunk of heights at a time
    (`TEMPLATE_SETS_BACKFILL`). Until it reaches our first stored block, the columns and the "All" pie start at the
    first counted epoch, and an epoch the walk is still inside is grouped from the heights counted so far. The API's
    `from_height` and `heights_counted` say how far it got.
  - A coinbase whose extranonce2 length doesn't reassemble is repaired as for the invalid-coinbase check: one other
    length that parses. Otherwise it is unidentified.

**What is derived** (**modelled**, when the page is read, per difficulty epoch of 2,016 blocks):

- **Sharing a provider.** Two nodes share a template provider when the sets both received are at least 80% of the
  smaller node's sets, and each has at least 5.
- **Providers.** The providers are the connected components of these links: every pair at or above the bar is a link.
  Nodes on one provider overlap almost completely. Solo pools, which build their own templates, match each other on a
  few tenths of a percent of their sets, and no pair of them has reached 5% in any epoch. Feeds under different
  providers can overlap more: in most epochs the strongest such pair is under a quarter of the smaller feed's sets,
  but in some (epoch 484) several are between 30% and 80%. What such an overlap means is not settled; a feed that
  switches provider within the epoch (below) is one way to get it. `/api/template-providers/evidence` serves every
  pair, and `/llms/providers` lists the strongest.
- **A feed that switches provider within an epoch** may join neither side, join one side, or link both into one
  provider, depending on how its sets fall on each side of the switch. In a pre-registered check, 21 such switches
  joined neither side 17 times and one side twice, and none linked two providers itself. Found afterwards, not
  registered: one switch at an uneven split, 14% into its epoch, did link two providers. No coalition count moved. That
  check only sees switches well inside the epoch, about 21-79% of the way through.
- **Which feeds a provider lists.** A feed is listed under one provider: the provider of its node with the most sets
  in that epoch, when that node has at least 5. A feed's smaller node can sit in another provider (a few of its
  templates paying another pool, sharing that pool's transaction sets) without listing the feed there.
- **Which blocks count for a provider.** A block's pool (what its coinbase pays or names) never changes; this rule
  decides only which template provider gets the block's credit in its epoch.
  - **Exact transaction-set match.** Where counted templates at the block's height carried exactly the active chain
    block's non-empty transaction set (`template_set_feeds.matched_block`, identical merkle branches), each matched
    `(feed, pool paid)` node with at least 5 distinct sets in the epoch names its template provider:
    - **One provider:** the block counts for that provider (even if its coinbase pays another pool, or another node of
      the same pool had more sets in the epoch, or its coinbase pool is unidentified).
    - **Several providers:** if the block's coinbase pool has a node (at least 5 sets) in one or more of those matched
      providers, the block counts for the matched provider whose node paying that pool has the most sets. A provider
      that did not carry the block's transaction set is never chosen. If none of the matched providers pays the block's
      pool (or the block's pool is unidentified), the block is left unplaced as **several providers** (`via` lists
      those blocks by the pool their coinbase paid).
  - **Fallback when unmatched.** When no stored template matched a provider in the epoch (no feed carried the set, an
    empty block, matched nodes had fewer than 5 sets, or an older height not yet re-counted with `matched_block`), the
    block falls back to the provider of its pool's node with the most sets in that epoch (an unidentified block is
    "unidentified"). It is "not on our feeds" when none of our feeds pays its pool in that epoch: we didn't collect
    that pool's templates then, so its template provider is unknown (`via` lists those blocks by pool).
  - **Scope and limits of this rule.** Blocks matching a single provider group are credited from their observed
    transaction set; blocks matching several groups (when a matched provider pays the block's pool) use the
    matched-payer tiebreak above, and unmatched, empty, or not-yet-re-counted blocks fall back to the pool's largest
    node. Those tiebreak and fallback credits remain unverified by a unique exact match. Counts above the provider
    level (blocks per pool paid) are unaffected by moving a block between providers that pay the same pool.
- **Miner-built.** A block whose coinbase names a DATUM template creator is miner-built, a kind of its own, split by
  creator. Creators that are the pool's own template servers are the exception (`POOL_OWN_TEMPLATE_CREATORS`, name
  prefixes, none by default): their blocks count for the pool.
  - **The creator** is the last part of the DATUM coinbase tag (primary tag, 0x0f, secondary tag) that isn't an exact
    pool marker (`DATUM_POOL_MARKERS` in `backend/analytics/pool_identification.py`: the pool's own primary tag and the
    gateway's default primary tag). The match is exact, not a substring, so a miner whose name contains "datum" is still
    a creator. A one-part tag names no one.
  - **A gateway's default secondary tag** (`DATUM_GATEWAY_DEFAULTS`, e.g. "DATUM User": the miner never named itself)
    is stored as its own value, `mining_pool.datum_gateway_default`, not as a creator: many miners can share it, so it
    names no one. Such a block is miner-built, with the creator "unnamed (default tag)": the gateway builds its
    templates from the miner's own node, and a default tag means the miner never set a name (inferred from the
    gateway's source, not yet measured against our feeds).
  - Changing these lists doesn't change stored blocks: `python -m coinbase_reanalysis --datum-creators [--dry-run]`
    re-runs the choice from each stored block's coinbase (only the creator keys change; the pool stays).
- **Per epoch.** Each block counts with its own epoch's template providers. A new epoch whose first heights aren't counted yet
  uses the last counted epoch's providers. Columns are epochs, the newest one so far included; the pies are the last
  144, 2,016, 12,096 and 52,416 blocks and all blocks from the first counted epoch, exact by height. The legend is
  ordered by the 2,016-block pie ([share windows](#share-windows)).
- **Pools excluded from the live site** are counted like any other ([the rule](#pools-excluded-from-the-live-site)): the
  counts are per height once its receive window has closed, so they are history.

**How the page shows it** (**modelled**, like the providers themselves). The page draws the chart of [Template
providers on Home](#template-providers-on-home), larger: one stacked column per difficulty epoch over all counted
history (the current epoch's column is its blocks so far and is provisional), with the same bands, colours and
hatching, the 50% line and the fewest modelled operators above half where it changes. Clicking a column (or ‹ ›, or the arrow
keys) selects its epoch; unless another is picked, it opens on the current epoch once it has 144 blocks, else the last
full one (a day's blocks are too few for shares to mean much; `/providers/<height>` is the epoch holding that height).
Below the chart, that epoch's providers are listed in the chart's colours, most blocks first, with the blocks, the
feeds each serves, the pools its templates pay, and the operator coalition counts for > 1/2 and > 1/3 of that epoch's
blocks with their error band and exact-match proven coverage ([Who would have to cooperate](#who-would-have-to-cooperate)). Any uncollected pool with a chart band (or at least 5% of the epoch's blocks) appears in its share rank, softly hatched in its pool colour and labelled "not on our feeds" (with `since block <H>` when previously collected), credited by coinbase pool rather than as a measured template provider; smaller uncollected pools stay together in the "not on our feeds" row at the bottom. A provider's name is a label — the pool with the most blocks among the pools its templates pay (falling
back to its paid pool, another identified pool, or its first feed, never "unidentified") — never an operator; a
provider with no block in the epoch isn't listed. A template creator whose name is a Bitcoin address is counted but not named: the page and its
link-preview image show no payout address or script.

**What it does not claim:**

- **Not ownership.** A shared template provider is not shared ownership or control. Feeds may buy templates from the
  same service, run the same software against the same node, or front another pool. We see only that the sets match
  ([glossary](glossary.md): template provider, operator, proxy pool).
- **Only our feeds.** A pool's blocks are attributed through the feeds we collect. Its other endpoints may be built
  differently, and a pool we don't collect from could share a provider we can't see.
- **The threshold is a choice.** It is 80% of the smaller node's sets, with at least 5 sets each. It is not a measured
  boundary. The counts behind every pair are stored and served per epoch (`/api/template-providers/evidence`; as text
  for AI agents, `/llms/providers`), so another threshold can be applied to the same data. The rule says "these feeds
  received the same work", not why.
- **The epoch window was tested, and it blurs a change of provider.** In a pre-registered test, grouping per 144 blocks
  instead of per epoch credited 0.2% of blocks to a different provider, against a pass bar of 1%. Those blocks belong
  to the few pools whose feeds move between providers within an epoch. The epoch credits such a pool's blocks to one
  provider for the whole epoch: one side, or, usually when it splits about evenly, neither. Changing the 5-set minimum
  to anything from 2 to 20 changed no block.
- **Timing isn't part of the rule.** Matching sets are counted whenever they arrived within the height.

### Threshold sensitivity

[/v/threshold](https://stratum.work/v/threshold) ("Where would you draw the line?"). How sensitive is an epoch's
headline >50% operator count (`k50`) to the 80% identical-work threshold?

- **Pair sharing** (**observed** counts, **modelled** grouping): for any finished difficulty epoch (defaulting to the
  latest complete epoch), the view reads the full pair-sharing table from `/api/template-providers/evidence` together
  with the epoch's miner-creator and unplaced-pool splits from `/api/template-providers`. Each comparable pair of
  `(feed, pool paid)` nodes is placed along `0–100%` by its exact unrounded share ratio
  `shared / min(sets_a, sets_b)` (displayed rounded down to two decimal places, matching `shareOf`). Pairs sharing zero
  non-empty sets are counted explicitly in the bold `0%` tick and in the `<3%` summary rather than omitted silently.
- **Minimum-sets filter** (**modelled**): the site's template-provider grouping uses `SETS_MIN = 5` at the 80% bar
  (where chance overlap across five sets is negligible). Sweeping down toward low thresholds (1%–40%), tiny nodes with
  only 5–50 sets produce discrete small-sample ratios (`1/5 = 20%`, `2/5 = 40%`) that can clutter the strip or form
  spurious bridges. `/v/threshold` therefore defaults to requiring at least **500** distinct non-empty transaction sets
  on both nodes of a pair (`≥ 500 sets/node`), explicitly counts every excluded low-set node and pair, and provides a
  Settings option to switch to `≥ 50 sets` or the exact site rule (`≥ 5 sets`). At `≥ 5 sets` and 80%, the swept
  `k50` and `k33` match `cooperate.ts` (`coalition`) identically; when `≥ 500 sets` differs from the `≥ 5 sets` count
  at 80%, the readout notes the site count alongside.
- **Full `0–100%` sweep and plateau** (**modelled**): an exact incremental union-find sweep evaluates every distinct
  pair share ratio from `100%` down to `0%`, combining threshold-linked template providers with same-pool operator
  joining (nodes paying the same identified non-excluded pool remain one modelled operator unit at every threshold, as
  in [Who would have to cooperate](#who-would-have-to-cooperate)). Below 80%, pairs below the site's bar merge
  providers; above 80%, multi-pool providers split along each paid pool's block count (`block_pools`, with any
  cross-pool exact-match blocks whose paid pool had no node in that provider staying with its largest-sets node).
  Because splitting units cannot decrease the fewest units above a fixed fraction, `k50(t)` and `k33(t)` are
  monotonically non-decreasing in threshold `t`, yielding one exact contiguous plateau interval around 80% where `k50`
  holds constant.
- **Limits.** The plateau width is specific to the selected epoch's block distribution and our collection coverage (an
  epoch with closer top-operator shares or mid-epoch provider switches can have a narrower plateau). Unplaced blocks
  (not on our feeds, unidentified, several providers) and miner-built blocks follow the same unit rules as
  [Who would have to cooperate](#who-would-have-to-cooperate) and are displayed alongside. Shared transaction sets
  measure identical template work, never shared ownership or operator identity.

### Share windows

**Share visuals default to the last 2,016 blocks** (**modelled**). A visual of each pool's or template provider's
share of blocks opens on the last 2,016 blocks. Its other ranges are whole difficulty epochs (6 epochs = 12,096
blocks, 26 = 52,416) or All. 144 blocks stays an option.

- **Why 2,016.** Blocks are found at random, so a share over a few blocks is mostly luck. One standard deviation of a
  25% share is 3.61 share points over 144 blocks and 0.96 over 2,016. In a pre-registered test, each range's shares
  were compared with the next 144 blocks: 504 points over 36 epochs. The last 2,016 blocks came closest. The error over
  144 blocks was 2.39 times as large, and 83% of it (0.834) was its own luck. 12,096 and 52,416 blocks lag a real
  change, at 4.25 and 15.35 times the error. Keyed by pool instead of provider, the result was 2,016 too.
- **Not share visuals:** the realtime and per-height views show single templates and blocks, not shares. Forks counts
  episodes, which are rare, over 6 or 26 epochs.

### A block's template provider

The blocks strip shows, per block, the template provider that built it, from
the block's own transaction set (`/api/block-providers`, `web/lib/blockProviders.ts`):

- **Matched templates** (**observed**). A stored template matched a block when it was received at that height inside
  the height's window and has exactly the block's merkle branches: the same transactions, in the same order, as for the
  height page's winning template ([Blocks](#blocks)). The block's coinbase isn't compared, so a feed that passed on
  another pool's set matches too. Each matched template's own coinbase is identified by the same pool-list rule as
  [Template providers](#template-providers) to place it on its `(feed, pool paid)` node.
- **The provider** (**modelled**). The template providers of the matched templates' `(feed, pool paid)` nodes in the
  block's epoch, as grouped on the Template providers page (requiring at least 5 distinct sets for the node in that
  epoch; a new epoch's first blocks use the last counted epoch's). Mapping each matched template through its own
  `(feed, pool paid)` node rather than through the feed's largest node keeps multi-node feeds and feeds that switch
  template provider mid-epoch from pulling in another provider or mis-crediting a block. One provider: the block is
  credited to it, named as on Template providers (the pool with most of its blocks that epoch, "+N" for the other pools
  its templates pay; two providers with the same name add their feeds). Several: no rule picks one (not the first to
  receive the set, not the block's pool), so the block names each. The block's pool is never used to choose: a pool's
  blocks are often built by another provider than the one its own feed is grouped with.
- **No provider.** A block nobody's feed matched says why, its top hatched: **not matched** when some feed's
  templates pay the block's pool in that epoch, **pool not collected** when none does or the block's pool is
  unidentified. A matched block whose matched nodes have no provider that epoch (too few sets, or not yet counted) says
  so. An empty block (coinbase only) proves nothing: every empty template matches it. A block whose merkle path isn't
  stored yet is shown as still being matched, and asked about again. When the block's coinbase identifies a pool (by
  payout address or tag), the tile also shows that pool name in parentheses so it stays distinct from a matched template
  provider.
- **Coverage** (**observed**, Epoch 486 check over 1,520 blocks, heights 979,776 to 981,295): under this `(feed, pool
  paid)` node rule, 69.7% of blocks (1,060) matched one template provider, 10.1% (153, or 12.6% of 1,213
  provider-matched blocks) matched several, 17.1% (260) matched none while a feed paying their pool was collected,
  3.0% (45) came from pools we don't collect, and 2 (0.1%) were empty; 87.6% of "several" blocks (134 of 153) were
  split operators or commercial middle-band set sharing rather than independent coincidence. Under the earlier
  feed-largest-node rule evaluated in the same pre-registered check, 68.0% matched one provider and 11.8% several
  (14.8% of provider-matched; about 75% split or shared): mapping through each matched template's own `(feed, pool
  paid)` node changed 4.5% of matched blocks (55 of 1,213, moving 26 spurious "several" blocks to one provider and
  removing extra providers on 29 others) and eliminated multi-node mis-credits seen in earlier epochs. The strip's
  hover gives the same split for the blocks it shows.
- **How it relates to the Template providers page.** Both use the same `(feed, pool paid)` node grouping and credit a
  single-provider exact match to that provider. They differ only when a block matches several providers (the strip
  lists every matched provider and picks none; the Template providers page picks the matched provider whose node paying
  the block's pool has the most sets, or leaves it unplaced as "several providers" if none does), when no feed matched
  or the block is empty (the strip shows `not matched` / `empty`; the Template providers page falls back to the pool's
  largest node in the epoch), or for miner-built blocks (shown as their own kind on the Template providers page).
- **Limits.** Matching uses every connection's templates, so work only one connection received still counts. Our
  feeds are the only witnesses: a set built by a provider we don't collect and also sent to one of our feeds credits
  the provider of that feed, and a cross-pool match when a pool's own feed is offline credits whichever collected
  feed's node carried the set. A newly started node (or a feed that just switched provider at the tip) stays matched
  without a provider until it has at least 5 counted sets in the epoch.

## Template positions 1-15

A template's merkle branches commit to its transactions without listing them. Branch 0 is the txid at position 1
(position 0 is the coinbase). Branch 1 is the hash of positions 2-3, branch 2 of positions 4-7, branch 3 of positions
8-15. The backend's resolver (`backend/resolver.py`, `RESOLVER_ENABLED`) reads positions 1-15 of every template from
those four branches and our own mempool record ([What is recorded](#what-is-recorded)), and stores them in
`template_decodes`.

**What is stored** (**verified**).
- **Position 1** is branch 0 itself, so it is always known, whether or not our mempool ever saw it.
- **Positions 2-3, 4-7 and 8-15** are stored only when transactions from our mempool reproduce branch 1, 2 or 3
  exactly. A hash match can't happen by chance, so a stored position is that template's transaction.
- **Levels are read in order** and stop at the first that doesn't match: a template is known at positions 1, 1-3,
  1-7 or 1-15 (`verified_to`; `full_15` when all fifteen are).
- **A level that doesn't match proves nothing about the pool.** The template may hold a transaction we never saw, or
  order the ones we saw differently from the order tried below. A miss is never read as "left out", "private" or
  "different".

**How a level is read.** Hashes can't be reversed, so the resolver guesses and checks. The candidates are the
transactions alive in our mempool when the template arrived, in the order a block assembler builds a block:
- the highest ancestor fee rate first, as recorded when each transaction entered (else its own fee rate), ties by
  txid;
- each transaction preceded by its unconfirmed ancestors still in the mempool, deepest first.

Positions 2-3 try every ordered pair of the first 40 candidates. Positions 4-7 try every ordered choice of 4 from the
next 10, and positions 8-15 every choice of 8 from the next 12, kept in candidate order. A level is read only when
the template's tree is full there (it has at least that many branches), so no leaf is duplicated.

**The parent block's transactions are left out.** Our recorder closes a transaction's row when our node sees the block
that mined it, a moment after the pools did. Right after a block, its transactions therefore still look alive in our
record, though no template building on that block can include them. Both those mined in it and those conflicting
with it are left out, including as inserted ancestors.

**Shared work.** Templates of one height on one parent with the same first four branches and the same branch count
have the same positions 1-15. Each such set is read once, against the mempool at the earliest time any
template carrying it arrived, and every template joins its set (the join is in the migration
`20261201000001_template_decodes.sql`). A height is read once its receive window has closed, over its non-empty
templates in that window on a Bitcoin block at h − 1 we know ([Which templates belong to a
height](#which-templates-belong-to-a-height)).

**Known limits.**
- Positions 16 and beyond aren't read.
- One candidate order is tried. A builder that orders differently (other policies, prioritised transactions,
  transactions we never received) reads as a miss, not as a difference.
- A set is read at its first arrival only. A later template carrying the same set gets the same positions, which it
  has by construction.
- Our mempool record has gaps (recorder restarts, our node's own policy), so misses are more frequent then.
- A mempool row older than 15 days isn't read as a candidate (the node expires them after 14).

### Template top view

[/v/template-top](https://stratum.work/v/template-top). What fee rates sit at positions 1–15 of each feed's templates
compared with our node's mempool (`/api/template-top`, `web/lib/templateTop.ts`)?

- **Unit** (**observed** + **verified**): over the last 36, 144 (default), or 504 closed decoded heights ending at the
  highest height in `template_decode_heights` (clamped at or below our active-chain tip), each feed's distinct
  non-empty transaction sets received inside each height's own receive window (`template_height_windows`, deduplicated
  across a feed's connections and re-sends with the same first four merkle branches and branch count) joined to
  `template_decodes`.
- **Fee rates** (**observed**): for positions 1, 3, 7, and 15 (only where `verified_to >= p`), each transaction's own
  fee rate (`fee / vsize`, sat/vB) from `mempool_txs` within a 15-day lookback before the height's reference time,
  summarized per feed as median (50th percentile) and interquartile range (25th–75th percentile). Position-1
  transactions not found in `mempool_txs` are counted explicitly (`pos1_not_in_mempool`) rather than dropped; verified
  transactions without a recorded fee or vsize are counted separately too (`missing_fee`).
- **Node mempool reference** (**modelled**): at each decoded height's median timeable (non-VPN) template receive time
  (`timing_source(s.kind)`, falling back to `blocks_best.seen_at` / `block_time` when no timeable source exists — never
  VPN-only receive times), the own fee rates at positions 1, 3, 7, and 15 of our node's alive mempool transactions over
  a full 15-day `first_seen` lookback, ordered by ancestor score (highest first, ties by txid) with each candidate's
  alive unconfirmed ancestors from `mempool_tx_inputs` inserted deepest-first before the candidate itself and
  transactions mined in or conflicting with the parent block at h − 1 excluded (matching Bitcoin Core's block assembler
  and `backend/resolver.py`).
- **Divergence & dip indicators** (**modelled**): at each height where both a feed's position fee rate and our node's
  mempool reference are known, sets are counted as below (`< 90%`), dipping (`< 50%`), or above (`> 110%`) our node's
  reference at that position and height. Focusing one position also shows the `< 50%` dip share by block height
  (Bitcoin time, with undecoded heights marked as gaps, never 0%, and dates in hover tooltips only).
- **Coverage & limits:** decoded coverage (`%` of sets verified to positions 3, 7, and 15; position 1 is always 100%)
  is always shown per feed. An undecoded level says only that our mempool candidates did not reproduce that merkle
  branch — never anything about the pool. Feeds sharing a template provider show their provider's transaction ordering
  rather than independent selection. Positions 1–15 show only the *top* of a template, never the minimum fee rate for
  next-block inclusion. Excluded pools count here like any other feed: every height shown is closed history at or below
  our tip ([the rule](#pools-excluded-from-the-live-site)).

## First transaction fee rate

The fee rate shown for a template's first transaction is that transaction's own fee divided by its size
(**observed**), from our Bitcoin node's record of its mempool.

When another transaction spends it and pays a higher rate (child pays for parent), a `+child` marker appears; hover it
for the child's combined rate (**modelled**). That number assumes the pool selected transactions the way Bitcoin Core
does and saw the same mempool our node saw, so it's shown beside the own rate rather than instead of it.

Only the first transaction can be identified from a template: the merkle path reveals its id and commits to the rest
without revealing them. See [first_transaction](first_transaction.md).

## Off-mempool transactions

[/v/off-mempool](https://stratum.work/v/off-mempool). For each active-chain block, the share of its non-coinbase
transactions that our Bitcoin node never had in its mempool before the block connected (**observed**). The
[mempool recorder](../mempool-recorder/README.md) writes this when the block connects: a block transaction counts as
never seen when no `mempool_txs` row for it starts within the recorder's lookback (15 days by default). The
transaction's position in the block is kept too (`mempool_offmempool`).

- **By template provider** (default view): one row per [template provider](#template-providers), a dot per measured
  block, grouped by the same rule as the Template providers "All" pie (`web/lib/templateProviders.ts` `blockProviders`:
  each block with its own epoch's providers, merged across epochs). The share reflects whoever chose the block's
  transactions rather than the brand on the coinbase. Each row's pooled share is its unseen transactions over all
  non-coinbase transactions of its measured blocks; blocks with no data count in its block total but never as 0%.
  Blocks whose epoch's transaction sets aren't counted yet sit in a row of their own ("provider not counted"). Switching
  to **By height** plots every block along a block-height axis with difficulty epochs and a strip showing record gaps.
- **Relay policy vs. remainder (current boundary):** this view currently shows the **combined** share of transactions
  never in our node's mempool (`policy_split: false`), because per-transaction relay-policy classification is not yet
  stored in the database (`mempool_blocks` / `mempool_offmempool`). The combined total mixes two different things:
  1. **Below Bitcoin Core's default relay policy:** transactions that fail default standardness or relay-fee policy
     (computable from a block and its spent outputs alone). Where a template provider's share is large, almost all of
     those transactions fail default relay policy — mostly zero-fee transactions with a dust output and their
     descendants — rather than being transactions our node missed. Once computed and stored, this count is a **lower
     bound**, because a check built from the block alone under-counts some refusals (for example cluster limits that
     depend on unconfirmed relatives outside the block).
  2. **The rest (never in our node's mempool):** transactions that passed checked relay-policy rules or whose path is
     not established. Even where neither our node nor a more permissive relay saw them, the data does not establish
     that they were private submissions, so the view never calls them private.
- **Coverage and gaps (`web/lib/offMempool.ts`):** a count is only a measurement when the recorder was following our
  node for long enough before the block. Otherwise the block shows as **no data**, never as 0%:
  - **Before the record:** blocks below the first height the recorder wrote.
  - **Missed:** an active-chain block with no recorder row (the recorder or our node was down when it connected).
  - **Unchecked:** a recorder row written while the recorder wasn't synced (`off_mempool_checked` false).
  - **After a gap:** the first 6 recorded blocks after any of the above, after a resync, and after the start of the
    record. Transactions broadcast while our node or the recorder wasn't following are missing from `mempool_txs`, so
    the next blocks would otherwise count them as never seen (the first ~3 blocks after a gap show inflated shares; 6
    is about twice that). Sync times come directly from `mempool_syncs` (recorded on every startup, ZMQ gap, failed
    block fetch, or size mismatch); for earlier history before `mempool_syncs` began, resync times fall back to rows
    closed with `removed_src = 'resync'`.
  - **Coinbase only:** a block with no transactions besides the coinbase has no share (0 of 0).
- **Limits:** for earlier history before `mempool_syncs` began, a resync that closed no rows leaves no trace in
  `mempool_txs`, so the 6 blocks after it show as measured, and legacy resync scans run in bounded 5-day chunks
  (caching immutable history older than 15 days; if a cold legacy scan is still completing or times out, the API
  returns `resync_checked: false` and the visual re-checks shortly). A low-fee transaction broadcast during a gap
  and mined much later still counts as never seen in that later block. Only active-chain blocks are shown; excluded
  pools count here because mined blocks and template providers are history, not live work.

## Fee revenue

[/v/fee-revenue](https://stratum.work/v/fee-revenue). When a block was found, how much would each template provider's
work have paid, compared with the others'?

- **Value at the block** (**observed**): per height and node (feed, pool paid), the total output value of the coinbase
  (subsidy plus fees) of the node's last template received before the active chain's block at that height arrived
  ([Arrival times](#arrival-times)), over the templates [Template providers](#template-providers) counts (non-empty,
  inside the height's window, on the Bitcoin block below). The backend stores it with the other per-height counts
  (`template_set_feeds.value_at_block`, `value_at_block_received`). Templates from VPN collector sessions are left out:
  their receive times include a tunnel. Blocks before height 976,000 have no arrival time, so no value.
- **Per provider** (**modelled**: rests on the template provider grouping): a node counts under its template provider
  in the block's epoch, and the provider's value is that of its latest template before the block. Only groups that are
  some feed's provider are shown; other nodes' values are counted as "ungrouped". A provider is one row across epochs,
  named by the first of its feeds by name ("+N" for its other feeds); the pools its templates pay are in its hover.
- **Compared** (**derived**): at each block with at least 5 providers, each provider's value minus the median
  provider's, in sats and as a share of the median provider's fees (its value minus the subsidy), so busy and quiet
  blocks weigh the same. The visual shows each block as a dot (last 144 blocks), or the 10th to 90th percentile and the
  median (last 2,016). The window ends at the highest counted height: a height is counted once its receive window has
  closed, about 2 hours after its block, so the newest dozen or so blocks aren't in it yet. The axis is cut at the 2nd and 98th percentile of all values shown; values beyond it are drawn
  hollow at the edge.

What it doesn't show: payments made outside the block (accelerators, side deals) aren't in the coinbase, so a
provider mining transactions paid that way shows less here, not more. A provider's position mixes what it selects and
how fresh its template is at the moment a block arrives (a provider that refreshes every 30 s is on average further
behind); the hover gives each template's age. Excluded pools count here, as on the Template providers page.

## Connections

[/v/connections](https://stratum.work/v/connections). What does each pool's connection to our collectors look like, and
which connections fail?

- **TCP state** (**observed**): each collector session reached directly (not through a VPN or a relay) records the
  kernel's `TCP_INFO` for its socket right after connecting, every 30 minutes, and just before it closes. Shown: the
  window scale the pool's side announced (set by its server's or front end's operating system and buffers), the minimum
  and median round trip per collection site, the round-trip variance, and retransmitted segments per 1,000 sent. The
  maximum segment size and path MTU are recorded but not shown: our own network caps them, so they are the same for
  every pool.
- **How connections ended** (**observed**): connections that ended in the window, by class: closed by the pool (EOF),
  reset, timed out, no answer to a request, other errors. Our own restarts are not counted.
- **Host** (**derived**): who owns the address a connection reached, from public data only: the routing registry
  (the AS announcing the address) and the address ranges cloud and CDN providers publish (AWS, Google Cloud,
  Cloudflare, Oracle Cloud, with region and service where given). A pool behind a CDN or an accelerator shows that
  front end, not its own servers. Nothing is sent to the pools beyond the collectors' normal sessions.
- **Same address as** (**observed**): other pools whose feeds reached one of the same addresses in the window. Two pools
  behind one CDN address share its front end, not necessarily an operator.
- **What it doesn't show**: addresses, ports, host names and DNS answers are collection details and are never shown.
  Equal window scales or hosts are likenesses, not proof that two pools are run by the same operator. A round trip of a
  few milliseconds from two distant sites means the address is served from many places (anycast); the visual leaves
  that reading to the hover. Excluded pools count here: this is history, not live work.

## Delivery spread

[/v/delivery-spread](https://stratum.work/v/delivery-spread). How far apart do a pool's direct collector connections
receive its first new-block work (`clean_jobs = true`), and does one connection consistently arrive first
(`/api/delivery-spread`, `web/lib/deliverySpread.ts`)?

- **What is measured** (**observed**): over the last 24, 72 (default), or 144 mined Bitcoin heights ending at our
  active-chain tip (`blocks_best`), each direct collector connection's earliest Bitcoin-parent template (`bitcoin_parents`
  at height − 1, inside `template_height_windows`) whose first row at that height has `clean_jobs = true`. Receive times
  are kernel timestamps (`SO_TIMESTAMPNS`, [Arrival times](#arrival-times)). At each height with at least two eligible
  direct connections for a pool, the visual computes the overall spread (`latest − earliest`), the median `|gap|` across
  same-site and cross-site connection pairs, each connection's offset after the pool's earliest direct connection, and
  which connection arrived first.
- **Clock error band & leader consistency:** across two separate collector machines, routine steady-state chrony clock
  uncertainty is ~13–16 ms (median 13.2–14.5 ms, 99th percentile 15.3–16.1 ms; [Clocks](#clocks)), marked as a shaded
  ±15 ms band. Differences inside ±15 ms across machines are not meaningful, and rare transient clock steps can briefly
  exceed the steady-state band. Each scope credits leadership strictly within that scope: **All direct** credits the
  earliest direct connection, **Same-site** credits the earliest replica within a site, and **Cross-site** groups
  arrivals by collection site (taking each site's fastest connection, labelled by that site's connection letters such as
  `a+b`, so two replicas alternating at the same site do not split their site's share). A pool shows a consistent leader
  badge (e.g. `a 96%` or `a+b 100%`) only when its median spread exceeds 15 ms and one connection or site beats its
  scope peer by more than 15 ms on at least 75% of compared heights (a modelled display threshold); otherwise rows above
  15 ms read `mixed`.
- **Same template vs. different templates** (**observed**): dots are filled when every participating connection in the
  selected scope received the exact same template copy (matching `prev_hash`, `merkle_branches`, `version`, `nbits`,
  and `ntime`) and hollow when connections received different templates as their first new-block job. A large spread on
  different templates may reflect connections being served different builds rather than network fan-out delay of one
  job (**inferred**: exact-copy matching also separates templates that differ only in `ntime`, while empty templates
  carry no transaction set and match trivially across independent builds).
- **Optional latency adjustment** (**modelled**): switching from **Observed (raw)** to **−RTT/2 (modelled)** subtracts
  each connection's recorded `latency_ms` (half round-trip time, [Latency adjustment](#latency-adjustment)). This
  assumes a symmetric network path (actual emission lies within `[received_at − RTT, received_at]`), is refreshed about
  once a minute rather than per template, and can lag for ~15–20 minutes after connect/reconnect while the kernel RTT
  estimate settles. Heights where any participating connection lacked a latency estimate are omitted from adjusted
  aggregates and counted explicitly rather than mixing adjusted and unadjusted times.
- **VPN exclusion & coverage:** connections routed through a VPN exit (`sources.kind = 'vpn'`) never enter timing
  comparisons (`timing_source(s.kind)`, [Several connections per pool](#several-connections-per-pool)); they are
  counted separately as excluded connections. Connections absent at height − 1 when another connection of the pool was
  already active there are skipped as newly connected (so mid-height reconnects do not read as slow delivery), and rows
  whose first template had `clean_jobs = false` are skipped too; every skipped count and every single-connection feed is
  reported in the visual's footer rather than dropped silently. Mid-height reconnects on a connection that was active at
  height − 1 can still create single-height outliers, which is why the visual leads with medians and interquartile
  ranges.
- **Excluded pools:** only mined Bitcoin heights at or below our active-chain tip are read (and the route fails closed
  when the tip is unknown), so this is history rather than live work and every feed counts like any other
  ([Pools excluded from the live site](#pools-excluded-from-the-live-site)).

## Collection coverage

[/v/coverage](https://stratum.work/v/coverage). Which heights did each feed's collectors cover, and where are the gaps?

- **What is counted** (**observed**): closed Bitcoin block heights at or below our active chain's tip, read from
  `template_set_heights` (every counted height, including heights with zero non-empty templates) and
  `template_set_feeds` (aggregated across `pool_id` per `(height, feed)`, over every connection of each feed). A
  height is counted once its 2-hour receive window closes, so the newest dozen or so blocks below our tip are not yet
  included.
- **All feeds, collection-wide outages, and uncounted heights:** the top bar summarizes all feeds together across the
  selected range (`Last 144 blocks`, `Last 2,016 blocks`, `Last 10,080 blocks`, or `All history`). Its coverage
  percentage divides heights with at least one non-empty template by **counted** heights in the range (matching
  per-feed percentages); heights without a `template_set_heights` row yet are reported separately as uncounted rather
  than penalizing coverage. Contiguous runs of zero-template heights (`templates = 0`, collection-wide outages) are
  kept separate from adjacent uncounted runs (`template_set_heights` row missing), each with exact height bounds,
  missing-height counts, and block header UTC timestamps.
- **Per-feed gaps and silent feeds:** for each feed active in the window, its span runs from `first_height` (or the
  start of the window if the feed was already recorded at an earlier height) to `last_height`. Any contiguous counted
  height(s) inside that span where the feed had no row in `template_set_feeds` is a gap; counted heights after
  `last_height` up to the window end are reported separately as trailing silence so retired feeds and recently silent
  feeds stay distinct without guessing why a feed stopped. Feeds recorded earlier in history that had zero non-empty
  templates across the entire selected window stay listed at 0% (silent) rather than vanishing.
- **Display bucketing vs. exact counts:** wide ranges are aggregated in SQL into at most 300 display buckets along the
  block-height axis (Bitcoin time, default) or the optional UTC header-time axis. Any bucket with at least one missing
  counted height draws an explicit gap notch so short gaps never blend into 100% coverage; mixed buckets containing
  uncounted heights draw a neutral uncounted indicator instead of a gap notch and list both counts on hover. Summary
  statistics (`coverage_pct`, `gap_count`, `longest_gap_heights`) are always exact across all heights in the span;
  clicking any row opens its exact gap intervals (capped at the 50 largest per feed and 200 intervals collection-wide,
  noting when capped).
- **Collector site changes:** where `sources` records a new direct (non-VPN, non-relay) collection site starting
  inside the displayed window, a data-driven vertical marker notes the height and UTC time of that collector site
  change.
- **Known limits:** `template_set_feeds` counts only **non-empty** templates building on our known Bitcoin parent
  block inside the height window ([Template providers](#template-providers)). A height where a feed sent only empty
  templates (or built only on another parent) therefore appears here as a 1-height non-empty gap, not necessarily a
  collector disconnect. Rows are feeds (our collector label for each pool endpoint), not template providers or
  operators. Excluded pools count here like any other feed: every height served is closed history at or below our tip.

## Rolled version-bit classes

[/v/version-bits](https://stratum.work/v/version-bits). What share of each pool's active-chain blocks falls into exact
BIP320 rolled version-bit classes in each 2,016-block difficulty epoch (`/api/version-bits`, `web/lib/versionBits.ts`)?

- **What is read** (**observed**): active-chain blocks from `blocks_best` (`height`, `version`, `block_time`, and
  `mining_pool`). No template data is read; no database migration is required.
- **Rolled bits** (**observed**): BIP320 general-purpose version rolling uses bits 13–28 of the 32-bit block header
  `nVersion`, extracted as an unsigned 16-bit integer `r = (version >>> 13) & 0xffff` (65,536 possible values). Every
  versioned block falls into exactly one of four mutually exclusive classes:
  - **Boundary masks** (`boundary`): `r ∈ {0x0000, 0x0007, 0xfff8, 0xffff}` — 4 values (0.0061% uniform chance).
  - **Top 4 bits only** (`top4`): `r = k · 4096` for `k = 1..15`, i.e. `(r & 0x0fff) === 0` and `r !== 0` — 15 values
    (0.0229% uniform chance).
  - **Single low bit** (`single_low`): `r = 2^i` for `i = 0..11`, i.e. `r > 0 && r < 0x1000 && (r & (r - 1)) === 0` —
    12 values (0.0183% uniform chance).
  - **Other** (`other`): all remaining 65,505 values (99.9527% uniform chance), always shown explicitly so the four
    classes sum to 100% of versioned blocks.
- **Grouping & coverage:** blocks are grouped by 2,016-block difficulty epoch (`floor(height / 2016)`) and by the
  block's identified mining pool (**inferred** from the coinbase against the pool list at identification time,
  [Blocks](#blocks)). Blocks whose pool was not identified count explicitly under `Unknown`; blocks without a stored
  header `version` are counted separately (`missing_version`) rather than dropped or treated as 0%. Pools below the
  selected minimum-block threshold for an epoch are combined into an explicit "Smaller pools" row rather than omitted.
  In the per-epoch trend strip, filtering to a single pool marks epochs where that pool mined zero blocks as gaps
  rather than 0%.
- **What it does not claim:** what produces each version-bit class (ASIC hardware, firmware, mining proxy, or stratum
  server configuration) is untested. The visual shows observed header version-bit patterns only — never hardware,
  firmware, or operator attribution. Excluded pools count here like any other pool: `blocks_best` holds public mined
  on-chain blocks, which are history rather than live work ([the rule](#pools-excluded-from-the-live-site)).

## Coinbase identity

[/v/coinbase-identity](https://stratum.work/v/coinbase-identity). Which pool identity does each feed's coinbase tag
claim over time, and when do feeds switch?

- **Why receive time and raw connections:** every collector connection is read separately from raw `templates` across
  all chains (not the one-stream-per-pool deduplicated views), so an identity switch on a single connection is visible
  rather than hidden. A shared UTC receive-time axis is used instead of block height because templates from other
  chains carry unrelated heights, and spotting simultaneous switches across feeds requires one clock.
- **Identity matching (inferred):** raw coinbase tag text varies from job to job (counters, stray bytes, per-region
  suffixes). The server (`/api/coinbase-identity`, `web/lib/coinbaseIdentity.ts`) applies `COINBASE_REDACT`
  (`web/lib/connectionMask.ts`), parses each sampled coinbase with the shared parser (`web/utils/coinbaseParser.ts`,
  with unique `extranonce2_length` repair in `0..16` for historical stale-extranonce templates), zeroes out the
  extranonce byte ranges inside `scriptSig`, decodes the full `scriptSig` as UTF-8 (matching `web/lib/coinbasePayer.ts`
  so tags inside AuxPoW bytes, after random push-header bytes, or mixing ASCII and non-ASCII characters still match),
  and checks it against the public pool list (`pools` / mempool `pools-v2.json`: literal `tags` first, then `regexes`).
  A tag that matches no listed pool is shown as **Unmatched** in a neutral colour with a sanitized plain-text sample
  from `coinbaseTagText` (at most 80 characters, never HTML) on hover; templates that fail strict parsing are shown and
  counted separately as **Unparsed** rather than dropped silently.
- **Hourly first/last sampling, switches, and splits:** to keep multi-week reads bounded on compressed TimescaleDB
  chunks, the server reads the first and last template (plus exact template count) per `(source_id, UTC hour)` in a
  single pass, caching settled hours in an LRU cache. When the first and last template of an hour match different
  identities, both are emitted so mid-hour switches remain visible; a switch that begins and reverts strictly between
  the first and last template of one hour is not seen. Switches are counted chronologically per connection and across
  connection handovers (each transition assigned once to the bucket where it occurred); a feed is marked **split** only
  when two of its connections simultaneously carry different identities, not when all connections transition together.
  Adjacent buckets with the same identity merge into run-length segments per connection while empty buckets stay visible
  as gaps. When a feed's connections disagree within a bucket, the strip splits proportionally by connection share, and
  the top bar counts how many feeds transitioned identity per bucket.
- **What it does not claim:** a coinbase tag is only what a pool writes in its scriptSig (**inferred**). It does not
  prove who chose the transactions (template provider) or who owns or operates the pool. Excluded pools' historical
  templates at or below our active chain's tip are included like any other feed; templates above our tip, received
  after the tip block, or while the tip is unknown are excluded (`POOL_BLACKLIST`).

## Tip disagreement

[/v/tip-disagreement](https://stratum.work/v/tip-disagreement). When do a pool's collector connections disagree about
the current chain tip, sending fresh old-tip work after another connection — or the same connection — has already moved
on?

- **Read over every connection** (**observed**): unlike the single-stream views
  ([Several connections per pool](#several-connections-per-pool)), this read checks every collector connection to each
  pool across the last 24, 72 or 144 blocks of our active chain (`blocks_best`, read in bounded chunks of at most 23
  evaluated heights — 24 scanned including `h − 1` — within each height's [window](#which-templates-belong-to-a-height)).
  Only templates whose `prev_hash` matches a known Bitcoin parent at `height − 1` (`bitcoin_parents`: active or recorded
  stale blocks) enter; templates on other chains or on unrecorded / never-appeared parents (shown on the [Forks](#forks)
  page) do not trigger tip disagreements here.
- **What is flagged**:
  - **Reversion** (**observed**): a connection receives a fresh template at height `h − 1` strictly after that same
    connection has already received a template at height `h` (strict `>` avoids flagging two templates delivered in one
    kernel read).
  - **Old-tip lag** (**modelled threshold**): a timeable connection that has not yet moved to height `h` receives a
    fresh template at height `h − 1` at least **2 seconds** after another timeable connection of the same pool has
    already received a template at height `h`. The 2-second threshold separates persistent old-tip work from ordinary
    block-transition propagation and delivery spread; templates arriving under 2 seconds are not flagged and are counted
    in the footer.
  - **Stale-parent split**: at height `h`, a connection receives a fresh template on a competing recorded stale Bitcoin
    block at `h − 1` after that connection itself (observed reversion), or at least **2 seconds** (modelled threshold)
    after another timeable connection of the same pool has already moved to the active chain's block at `h − 1`.
- **False-positive guards** (counted in the footer, never dropped silently):
  - **Delayed copies**: a non-empty template whose exact copy (`height`, `prev_hash`, `merkle_branches`, `version`,
    `nbits`, `ntime`) had already been received by another timeable connection of the same pool strictly before the
    pool moved to `h` (or to the active parent for stale-parent splits) is excluded as a delayed delivery rather than
    fresh old-tip work.
  - **Stuck re-sends**: a template repeating an already-seen `(job_id, ntime)` on that connection, carrying a backward
    `ntime` (lower than an earlier template on that connection and parent, regardless of `clean_jobs`), or repeating
    the same `ntime` without `clean_jobs = true`, is excluded from fresh old-tip counts.
  - **Reconnects**: a template immediately following a change of `extranonce1` on that connection (a new Stratum
    session) is excluded as a reconnect catch-up job.
- **VPN connections** (`timing_source()` false): a VPN connection's receive times include a tunnel and never set a
  pool's move time, never trigger cross-connection old-tip lag, and never report a lag duration. Only an
  intra-connection reversion on the same TCP stream is counted, drawn hollow and marked untimed.
- **Coverage and limits**: connections are named only by their per-pool letters (`a`, `b`, …), never by site, host or
  replica; `job_id`, `extranonce1` and coinbase bytes never leave the database. A pool with only one timeable
  connection in the window can show same-connection reversions but cannot show cross-connection lag, and is drawn with
  a dashed track; unobserved heights appear as gaps. Why connections disagreed (for example, separate pool servers or
  delayed block propagation) is an inference and is not measured here. Excluded pools count at mined heights at or
  below our tip (history, not live work); when our tip is unknown, reads fail closed.

## Reported hashrate

`reported_hashrate` holds each pool's hashrate **as the pool reports it**, collected once a day from a third-party
pool-statistics site (`python -m reported_hashrate`, off unless configured). It is neither observed nor verified: it
is a claim the pool publishes about itself, and nothing here checks it. Summed over all pools, the claims exceed the
site's own network estimate (about 104% in one unpublished sample), so they can't all be right.

It is kept apart from block shares, which are measured from the blocks our node sees: the two are never merged into
one figure. Each row is one hour of the site's hourly series for one pool (the site's hourly average, floored to the
hour), stored with the site's network estimate at fetch time. It is the one table rewritten by design: a later fetch
overwrites the hours it covers again with the site's latest values, and `fetched_at` says which fetch a row is from.
Hours without a value have no row. A file that fails its sanity checks (too few pools, no network estimate, a series
that doesn't reconstruct to the site's own last-hour average) is not written at all, nor is anything when the site's
page names no `last_time` token (the data file is fetched with it).

## Height digest

`/api/height-digest?height=H` and its text form `/llms/height/H` (`/llms/height/last` for the tip) state one height in
a few KB, for AI agents and scripts that can't read a height's templates (megabytes). Every number is counted in the
database from the stored templates and blocks; no template is served, so nothing that identifies our connections is.

What is counted, per feed, from the templates received inside the height's window
([above](#which-templates-belong-to-a-height)) on **every connection** of the feed (**observed**):

- **Templates:** exact copies on a feed's connections count once (the duplicate rule of
  [Several connections per pool](#several-connections-per-pool)); a re-send with another `ntime` is another template.
- **Sets:** distinct non-empty transaction sets (merkle branches), on any parent.
- **Empty start:** from the feed's first template, if it was empty, to its first with transactions; 0 when its first
  template had transactions.
- **First template:** after the earliest feed's, by receive time, not latency adjusted. It is only the feed's first
  for the height when we also hold a template from it at the height before (`reliable`, as
  `/api/block-pool-first-seen` marks it); only such a feed can be the earliest.
- **Parents:** the blocks its templates build on, each as the active chain's block at height - 1, a recorded stale
  block, or no block we know.
- **Pairs:** for two feeds, the distinct non-empty sets both received at this height. Identical sets within one height
  are not a template provider: that is judged per difficulty epoch ([Template providers](#template-providers)).

The block is the active chain's, with the feeds whose templates carried exactly its transaction set
(**verified**, as in [Blocks](#blocks)); its pool is the stored identification (**inferred**).

**The baseline** is the same counts over the 20 heights before, so a reader can tell an ordinary height from an
unusual one. **Departures** are **modelled**: thresholds we chose, each listed with the numbers it rests on. Nothing
is compared against fewer than 10 heights with templates. A value departs when it is more than twice the highest of
the heights before, or under half the lowest; a late first template or a long empty start must also exceed the
highest by 5 s; per-minute rates are compared only at a height that has its block and lasted 2 minutes or more, against
heights that lasted at least 1; a feed is "usually there" at 80% of the heights, and a pair's identical sets at 95% of
the heights where both sent sets (checked at heights lasting 2 minutes or more when each feed sent at least 5 sets). A
stored finding, an empty block, a feed on a parent other than the active chain's block, and rare mid-height template
changes on one connection are always listed (**observed**). Mid-height template changes (`web/lib/midHeightChanges.ts`) check three
fields per collector connection inside the height's window and deduplicate per feed:

- **Block version:** changes to the template's header `version` outside the BIP320 general-purpose version-rolling
  bits (`0x1fffe000`, bits 13–28); the coinbase transaction's own version is not checked here.
- **Coinbase payout outputs:** changes to the ordered non-`OP_RETURN` output scripts (ignoring output values,
  `OP_RETURN` commitments, and any extranonce bytes inside a script), parsed strictly with unique `extranonce2_length`
  repair in `0..16` (unparseable coinbases are skipped).
- **Coinbase tag:** changes to the scriptSig's printable text runs outside the BIP34 height, AuxPoW commitment,
  extranonce bytes, and pushed Unix time (after applying `COINBASE_REDACT`), ignoring numeric counters, case, edge
  punctuation, and steady differences between separate connections of a feed. Within a connection's templates that
  share the same anchored tag prefix and remaining chunk length (outside AuxPoW), byte offsets where peer templates
  carry non-printable binary data — or a single varying byte glued directly to a letter immediately before a varying
  non-printable trailer — are masked as binary fields. Consequently, any tag change that alters chunk length, sits in
  its own push inside a push-only `scriptSig`, or does not overlap non-printable peer bytes is detected; an
  equal-length raw-concatenated change whose differing bytes land on offsets where same-length peer templates carry
  non-printable binary bytes (or on that single-byte boundary) is conservatively masked to prevent false positives from
  random nonces.

The rules are in `web/lib/heightDigest.ts` and `web/lib/midHeightChanges.ts`. Observations that are true of almost every block (the same first transaction on several
feeds, different merkle branches, empty templates in the first seconds, feeds changing at the same moment, a block
with no matching template, every feed on one parent) are never departures; the text page lists them as routine.

Limits: a gap in our collection looks the same as a feed that sent nothing. Fork episodes come from the Forks summary,
computed at its own tip, which the digest states; the parents come from the templates themselves. A pool excluded
from the live site has its feed in a digest at or below our tip and left out above it, the baseline included, so the
comparison stays like for like.

## Older history

Templates recorded before mid-November 2026 have weaker timing and, in places, stale extranonce values. They are kept
as recorded, in UTC (checked for time-zone shifts; none were found).

**Times.** They were taken by the collecting program right after reading from the network, not by the kernel, and
before January 2025 after the message was parsed. Treat millisecond-level differences in that period with care.

**Extranonce values from June 2024 to January 2025 can be stale.** In that period a template received after a
reconnect could carry the previous connection's `extranonce1` and `extranonce2_length`.
- **The effect.** When the two connections' extranonce sizes differed, `coinbase1 + extranonce1 + extranonce2 +
  coinbase2` doesn't form a valid transaction. A scan of every feed, sampling the first 15 s of each hour from June
  2024 to November 2026, found this for a few feeds from July 2024 to January 2025, and only for isolated templates
  after that; one feed's mismatches in late January to early February 2025 aren't explained by it. When the sizes
  matched, the stored `extranonce1` is the previous connection's, and nothing in the data reveals it.
- **What it doesn't affect.** The coinbase outputs sit in `coinbase2` and are unaffected.
- **How the analysis handles it.** Every template's coinbase is reassembled and parsed strictly: exactly one input
  spending nothing, at least one output, no bytes missing or left over. If the stored `extranonce2_length` doesn't
  produce such a transaction, every other length from 0 to 16 is tried, and the coinbase is used only if exactly one
  length works. Nothing is inferred beyond that. Each block's analysis records, per pool, how many templates needed
  another length (`coinbase_parse.repaired`) and how many parsed with none (`coinbase_parse.unparsed`, not checked
  further), so these cases stay visible instead of being dropped.
