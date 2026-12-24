import { NextRequest, NextResponse } from "next/server";
import { getBlockByHeight, getHighestBlock, getInterestingBlocks, knownBlockHashes } from "@/lib/db/blocks";
import { classifyPrevHashes, unknownParentKinds } from "@/lib/forkStatus";
import { getAllMiningNotifyAtHeight } from "@/lib/db/mining-notify";
import { maskTemplates } from "@/lib/connectionMask";
import { filterBlacklistedAboveTip } from "@/lib/poolBlacklist";
import { getDrillBlocks } from "@/lib/db/unknown-parents";
import { limitPastHeight } from "@/lib/heightRateLimit";
import { withHeightConcurrency } from "@/lib/heightConcurrency";
import { formatCoinbaseRaw, reverseHex } from "@/utils/formatters";
import { 
  formatCoinbaseScriptASCII, 
  computeCoinbaseOutputValue, 
  computeFirstTransaction, 
  computeCoinbaseOutputs,
  EMPTY_TEMPLATE
} from "@/utils/bitcoinUtils";

const enableHistoricalData = (process.env.ENABLE_HISTORICAL_DATA ?? "true").toLowerCase() === "true";

/**
 * Heights per request: one, all the app asks for. A height's templates with their decoded fields take tens of MB of
 * heap while the response is built (measured: ~35 MB for ~2,200 templates, ~80-110 MB for ~7,400), so a list of
 * heights could run the process out of heap in one request. The response keeps its `results` array.
 */
export const MAX_HEIGHTS = 1;

/**
 * API endpoint that returns Bitcoin mining data with all computed values for analysis
 * 
 * This endpoint returns all the original stratum v1 messages along with
 * additional decoded fields that are computed in the client application.
 * It also includes block details for the requested height(s) and the previous height.
 * 
 * Query parameters:
 * - height: Single block height (a comma-separated list is refused: MAX_HEIGHTS)
 * 
 * Example usage:
 * - /api/analysis-data?height=800000
 * 
 * Response format:
 * {
 *   "results": [
 *     {
 *       "height": 800000,
 *       "mining_notifications": [...],
 *       "block_details": {...},
 *       "previous_block": {...},
 *       "blocks": [{ hash, height, best, miner, seen_ms, stale_only }]   // blocks at height - 1 and height
 *     },
 *     ...
 *   ]
 * }
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const heightParam = searchParams.get('height');
  const interesting = searchParams.get('interesting');
  
  // If interesting=true, return a list of interesting blocks (excluding pool_identification-only)
  if (interesting === 'true') {
    try {
      const items = await getInterestingBlocks();
      return NextResponse.json({ items });
    } catch (e) {
      console.error('Error fetching interesting blocks:', e);
      return NextResponse.json({ items: [] });
    }
  }

  if (!heightParam) {
    return NextResponse.json({ error: "Missing block height" }, { status: 400 });
  }
  
  try {
    // Parse heights (single height or comma-separated list)
    const heights = heightParam.split(',').map(h => parseInt(h.trim())).filter(h => !isNaN(h));
    
    if (heights.length === 0) {
      return NextResponse.json({ error: "Invalid block height" }, { status: 400 });
    }
    if (heights.length > MAX_HEIGHTS) {
      return NextResponse.json({ error: "One height per request" }, { status: 400 });
    }
    // Past heights per client (HEIGHT_RATE_LIMIT, off by default)
    const limited = await limitPastHeight(request, heights[0], () => getHighestBlock().then(b => b ? Number(b.height) : null));
    if (limited) return limited;

    // Bound concurrent full-height loads/decodes in memory (HEIGHT_CONCURRENCY_LIMIT, default 2; #366)
    return await withHeightConcurrency(request.signal, async () => {
      // Blacklisted pools (POOL_BLACKLIST) are kept out of the realtime view only: templates above the tip (the work
      // being handed out now) are filtered, mined heights keep them for analysis.
      const tip = enableHistoricalData ? ((await getHighestBlock())?.height ?? null) : null;

      // MAX_HEIGHTS above
      const results = [];
      for (const height of heights) results.push(await (async () => {
        // Fetch mining notifications for the requested height
        // extranonce1 identifies the collector's connection: masked (#105) before anything is derived from it, so
        // coinbaseRaw and the ASCII text carry the pseudonym too.
        const miningNotifications = enableHistoricalData
          ? maskTemplates(filterBlacklistedAboveTip(await getAllMiningNotifyAtHeight(height), height, tip, n => n.pool_name))
          : [];
        
        // Fetch block details for the requested height and previous height
        const currentBlock = await getBlockByHeight(height);
        const previousBlock = await getBlockByHeight(height - 1);
        
        const processedData = miningNotifications.map(notification => {
          let coinbaseRaw = '';
          let coinbaseScriptASCII = '';
          let coinbaseOutputValue = 0;
          let firstTransaction = EMPTY_TEMPLATE;
          let coinbaseOutputs: ReturnType<typeof computeCoinbaseOutputs> = [];

          try {
            coinbaseRaw = formatCoinbaseRaw(
              notification.coinbase1,
              notification.extranonce1,
              notification.extranonce2_length,
              notification.coinbase2
            );
            coinbaseScriptASCII = formatCoinbaseScriptASCII(coinbaseRaw);
            coinbaseOutputValue = computeCoinbaseOutputValue(coinbaseRaw);
            firstTransaction = computeFirstTransaction(notification.merkle_branches);
            coinbaseOutputs = computeCoinbaseOutputs(coinbaseRaw);
          } catch (err) {
            console.error(
              `[analysis-data] Error processing notification for pool="${notification.pool_name}" height=${notification.height}:`,
              err
            );
          }
          
          // Handle prev_hash endianness - use only the reversed (big-endian) format
          const prevHash = reverseHex(notification.prev_hash);
          
          // Return the original notification with the additional computed fields
          return {
            // Original fields from the notification (excluding coinbase1 and coinbase2)
            id: notification.id,
            pool_name: notification.pool_name,
            timestamp: notification.timestamp,
            height: notification.height,
            prev_hash: prevHash, // Use only the reversed (big-endian) format
            merkle_branches: notification.merkle_branches,
            version: notification.version,
            nbits: notification.nbits,
            ntime: notification.ntime,
            clean_jobs: notification.clean_jobs,
            extranonce1: notification.extranonce1,
            extranonce2_length: notification.extranonce2_length,
            
            // Computed fields
            coinbaseRaw,
            coinbaseScriptASCII,
            coinbaseOutputValue,
            first_transaction: firstTransaction,
            coinbase_outputs: coinbaseOutputs,
          };
        });
        
        // Fork visual (#212): what each prev hash is relative to the best chain as stored now. Only when the
        // templates disagree on the parent, so the usual single-parent height costs no extra query.
        const prevHashes = [...new Set(processedData.map(n => n.prev_hash).filter(Boolean))];
        const prevHashStatus = prevHashes.length > 1
          ? classifyPrevHashes(prevHashes, previousBlock?.block_hash, await knownBlockHashes(prevHashes))
          : null;
        // For the parents we have no block for: the kind the Forks page infers (other chain, unrecorded block, …).
        const prevHashKind = unknownParentKinds(prevHashStatus, processedData, height, previousBlock?.bits, currentBlock?.bits);

        // The fork timeline's arrival markers: every block we know at height - 1 and height (best and stale), with the
        // time our node saw it; null when that wasn't recorded (older history: no marker). The Forks drill-in's blocks
        // (getDrillBlocks: every block names its miner). Markers are extras: a failed read leaves them out, not the height.
        const blocks = enableHistoricalData
          ? await getDrillBlocks(height).then(
              rows => rows.map(b => ({
                hash: b.block_hash, height: b.height, best: b.best, miner: b.miner ?? null,
                seen_ms: b.seen ? Number(b.arrival_ms) : null, stale_only: b.stale_only,
              })),
              err => { console.error(`[analysis-data] blocks at ${height}:`, err); return []; })
          : [];

        // Return the result for this height
        return {
          height,
          mining_notifications: processedData,
          prev_hash_status: prevHashStatus,
          prev_hash_kind: prevHashKind,
          blocks,
          block_details: currentBlock ? {
            height: currentBlock.height,
            hash: currentBlock.block_hash,
            timestamp: currentBlock.timestamp,
            mining_pool: currentBlock.mining_pool,
            size: currentBlock.size,
            weight: currentBlock.weight,
            version: currentBlock.version,
            merkle_root: currentBlock.merkle_root,
            bits: currentBlock.bits,
            nonce: currentBlock.nonce,
            difficulty: currentBlock.difficulty,
            transaction_count: currentBlock.transactions
          } : null,
          previous_block: previousBlock ? {
            height: previousBlock.height,
            hash: previousBlock.block_hash,
            timestamp: previousBlock.timestamp,
            mining_pool: previousBlock.mining_pool
          } : null,
        };
      })());
      
      // Return all results
      return NextResponse.json({ results });
    });
  } catch (error: Error | unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error in analysis-data API:', error);
    return NextResponse.json({ error: errorMessage }, { status: 500 });
  }
} 
