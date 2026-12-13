// GET /health: the app answers and PostgreSQL answers `SELECT 1` within timeoutMs.
// Light on the database: a result is reused for cacheMs, callers arriving together share one check, and
// while an earlier check is still stuck (database unreachable) no new one is started. Only "ok",
// "unavailable" or "timeout" is ever reported: never the error, connection string or a stack trace.
function createHealthCheck({ query, timeoutMs = 2000, cacheMs = 5000, now = Date.now, log = console } = {}) {
  let cached = null;
  let inflight = null;
  let stuck = null;                 // the previous SELECT 1 that timed out and has not settled yet
  let lastOk = true;

  async function probe() {
    if (stuck) return { ok: false, database: 'timeout' };
    let timer;
    const running = Promise.resolve().then(() => query('SELECT 1'));
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
    try {
      const outcome = await Promise.race([running.then(() => 'ok'), timeout]);
      if (outcome === 'timeout') {
        stuck = running;
        running.then(() => {}, () => {}).finally(() => { if (stuck === running) stuck = null; });
        return { ok: false, database: 'timeout' };
      }
      return { ok: true, database: 'ok' };
    } catch {
      return { ok: false, database: 'unavailable' };
    } finally { clearTimeout(timer); }
  }

  return function check() {
    if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.result);
    if (!inflight) {
      inflight = probe().then((result) => {
        cached = { at: now(), result };
        inflight = null;
        if (result.ok !== lastOk) {
          if (result.ok) log.log('[health] database reachable again');
          else log.error(`[health] database check failed: ${result.database}`);
          lastOk = result.ok;
        }
        return result;
      });
    }
    return inflight;
  };
}

// Express handler: 200 {"status":"ok","database":"ok"} or 503 {"status":"error","database":"…"}.
function healthHandler(check) {
  return async (req, res) => {
    const result = await check();
    res.set('Cache-Control', 'no-store');
    res.status(result.ok ? 200 : 503).json({ status: result.ok ? 'ok' : 'error', database: result.database });
  };
}

module.exports = { createHealthCheck, healthHandler };
