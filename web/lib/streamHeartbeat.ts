// An SSE comment line (ignored by EventSource) that /api/stream sends this often, so a quiet stream never looks idle to a
// proxy or CDN in front of the web app. Such idle timeouts can be as short as 30 s (CloudFront's default origin read
// timeout), so the heartbeat comes at half that. Templates normally arrive every few seconds, so this only matters
// when every pool is quiet.
export const HEARTBEAT_MS = 15_000;
export const HEARTBEAT = ': keepalive\n\n';
