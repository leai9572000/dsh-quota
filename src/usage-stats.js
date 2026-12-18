/**
 * Local usage statistics for dsh-quota, adapted from inezmitche46-maker/dsh-usage-stats (MIT).
 * The overview reads session checkpoints across log versions. The cache calendar
 * reads model response usage from the session logs to split use by local date.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

export const USAGE_SUMMARY_PATH = '/__dsh-quota/usage-summary';
/** Reuse a computed summary for this long before folding again. */
const CACHE_TTL_MS = 30_000;
/** Milliseconds in one local day. */
const DAY_MS = 86_400_000;
/** Session rows shipped to the page (the ranking is capped; totals are not). */
const SESSION_LIMIT = 200;
const SESSION_LOG = /^session(?:\.v(\d+))?\.jsonl\.zstd$/;

/**
 * Local day key of one instant.
 * @param ts - epoch milliseconds.
 * @returns `YYYY-MM-DD` in local time.
 */
function dayKeyOf(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Whether a socket peer is the local machine.
 * @param address - `req.socket.remoteAddress`.
 * @returns true for IPv4/IPv6 loopback forms.
 */
function isLoopback(address) {
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || (typeof address === 'string' && address.startsWith('127.'));
}

function cacheDay(date) {
  return { date, tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, sessions: 0, turns: 0, steps: 0 };
}

/** Read recorded model responses for one session, keeping only per-day totals. */
function readCacheDays(buffer) {
  const days = new Map();
  for (let offset = 0; offset < buffer.length;) {
    let frame;
    try {
      // DSH appends independent zstd frames containing complete JSONL rows.
      frame = zstdDecompressSync(buffer.subarray(offset), { info: true });
    } catch {
      // An active session can have a partially written final frame.
      return { days, complete: false };
    }
    const frameLength = frame.engine.bytesWritten;
    if (frameLength <= 0) return { days, complete: false };
    offset += frameLength;
    for (const line of frame.buffer.toString('utf8').split('\n')) {
      if (!line.includes('"assistant/message"') && !line.includes('"assistant/chunk"')) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const usage = event.type === 'assistant/message' ? event.data?.usage
        : event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage'
          ? event.data.chunk.usage : undefined;
      if (!usage || !Number.isFinite(event.time)) continue;
      const { inputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0 } = usage;
      const tokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
      if (tokens <= 0) continue;
      const date = dayKeyOf(event.time);
      const day = days.get(date) ?? { ...cacheDay(date), turnIds: new Set() };
      day.tokens += tokens;
      day.input += inputTokens;
      day.cacheRead += cacheReadTokens;
      day.cacheWrite += cacheWriteTokens;
      day.output += outputTokens;
      day.steps += 1;
      if (event.data.turn !== undefined) day.turnIds.add(event.data.turn);
      days.set(date, day);
    }
  }
  return { days, complete: true };
}

/** Fold each session's latest log version, reusing files that have not changed. */
export async function buildDailyCache(root, fileCache = new Map()) {
  let entries;
  try {
    entries = await readdir(root, { recursive: true, withFileTypes: true });
  } catch (error) {
    return error.code === 'ENOENT' ? [] : null;
  }
  const files = new Map();
  for (const entry of entries) {
    const match = entry.isFile() && SESSION_LOG.exec(entry.name);
    if (!match) continue;
    const version = Number(match[1] ?? 1);
    const current = files.get(entry.parentPath);
    if (!current || version > current.version) {
      files.set(entry.parentPath, { version, path: join(entry.parentPath, entry.name) });
    }
  }

  const totals = new Map();
  const nextCache = new Map();
  for (const file of files.values()) {
    let days;
    try {
      const { ino, size, mtimeMs } = await stat(file.path);
      const stamp = `${ino}:${size}:${mtimeMs}`;
      const cached = fileCache.get(file.path);
      const log = cached?.stamp === stamp ? cached : readCacheDays(await readFile(file.path));
      days = log.days;
      if (cached?.stamp === stamp || log.complete) nextCache.set(file.path, { stamp, days });
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      return null;
    }
    for (const [date, day] of days) {
      const total = totals.get(date) ?? cacheDay(date);
      total.tokens += day.tokens;
      total.input += day.input;
      total.cacheRead += day.cacheRead;
      total.cacheWrite += day.cacheWrite;
      total.output += day.output;
      total.steps += day.steps;
      total.turns += day.turnIds.size;
      total.sessions += 1;
      totals.set(date, total);
    }
  }
  fileCache.clear();
  for (const [path, cached] of nextCache) fileCache.set(path, cached);
  return [...totals.values()].sort((left, right) => left.date.localeCompare(right.date));
}

/**
 * Read one checkpoint file into the fields the page needs.
 * @param filename - absolute cache file path.
 * @param id - session id taken from the file name.
 * @returns a session row, or undefined for an unreadable/incompatible file.
 */
async function readCheckpoint(filename, id) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(filename, 'utf8'));
  } catch {
    return undefined;
  }
  const record = parsed?.record;
  const identity = record?.identity;
  const rows = record?.rows;
  if (identity === undefined || rows === undefined) return undefined;
  const totals = rows.tokenUsage?.val?.totals;
  if (totals === undefined) return undefined;
  const tokens = (totals.uncachedInputTokens ?? 0)
    + (totals.cacheReadTokens ?? 0)
    + (totals.cacheWriteTokens ?? 0)
    + (totals.outputTokens ?? 0);
  if (tokens <= 0) return undefined;
  const lastPromptAt = rows.sessionListMetadata?.val?.lastPromptAt;
  const createdAt = typeof identity.createdAt === 'number' ? identity.createdAt : 0;
  const model = rows.modelSelection?.val?.lastUsed;
  const stats = rows.sessionStats?.val;
  return {
    id,
    title: typeof rows.title?.val === 'string' ? rows.title.val : '',
    cwd: typeof identity.cwd === 'string' ? identity.cwd : '',
    createdAt,
    lastActiveAt: Math.max(createdAt, typeof lastPromptAt === 'number' ? lastPromptAt : 0),
    formatVersion: identity.formatVersion ?? null,
    tokens,
    input: totals.uncachedInputTokens ?? 0,
    cacheRead: totals.cacheReadTokens ?? 0,
    cacheWrite: totals.cacheWriteTokens ?? 0,
    output: totals.outputTokens ?? 0,
    turns: typeof stats?.turns === 'number' ? stats.turns : 0,
    steps: typeof stats?.steps === 'number' ? stats.steps : 0,
    provider: typeof model?.provider === 'string' ? model.provider : '',
    model: typeof model?.model === 'string' ? model.model : '',
  };
}

/**
 * Fold session rows into the page payload.
 * @param dir - the projection cache's session directory.
 * @returns the aggregate summary.
 */
export async function buildSummary(dir) {
  let names;
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json'));
  } catch {
    return {
      available: false,
      generatedAt: Date.now(),
      counts: { sessions: 0, checkpoints: 0, turns: 0, steps: 0 },
      totals: { tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
      sessions: [],
      daily: [],
      models: [],
      streak: { current: 0, longest: 0 },
      peak: null,
    };
  }

  const rows = [];
  for (const name of names) {
    const row = await readCheckpoint(join(dir, name), name.slice(0, -'.json'.length));
    if (row !== undefined) rows.push(row);
  }

  const totals = { tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const byDay = new Map();
  const byModel = new Map();
  let peak = null;
  let turns = 0;
  let steps = 0;

  for (const row of rows) {
    totals.tokens += row.tokens;
    totals.input += row.input;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.output += row.output;
    turns += row.turns;
    steps += row.steps;
    if (peak === null || row.tokens > peak.tokens) peak = row;

    const key = dayKeyOf(row.lastActiveAt > 0 ? row.lastActiveAt : row.createdAt);
    const day = byDay.get(key) ?? { date: key, tokens: 0, sessions: 0, turns: 0, steps: 0 };
    day.tokens += row.tokens;
    day.sessions += 1;
    day.turns += row.turns;
    day.steps += row.steps;
    byDay.set(key, day);

    const modelKey = row.model === '' ? '' : `${row.provider}/${row.model}`;
    const bucket = byModel.get(modelKey) ?? { key: modelKey, provider: row.provider, model: row.model, tokens: 0, sessions: 0 };
    bucket.tokens += row.tokens;
    bucket.sessions += 1;
    byModel.set(modelKey, bucket);
  }

  const dayKeys = [...byDay.keys()].sort();
  let longest = 0;
  let run = 0;
  let previous = null;
  for (const key of dayKeys) {
    const ts = new Date(`${key}T00:00:00`).getTime();
    run = previous !== null && Math.round((ts - previous) / DAY_MS) === 1 ? run + 1 : 1;
    previous = ts;
    longest = Math.max(longest, run);
  }
  let current = 0;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let cursor = today.getTime();
  if (!byDay.has(dayKeyOf(cursor))) cursor -= DAY_MS;
  while (byDay.has(dayKeyOf(cursor))) {
    current += 1;
    cursor -= DAY_MS;
  }

  rows.sort((left, right) => right.tokens - left.tokens);
  return {
    available: true,
    generatedAt: Date.now(),
    counts: { sessions: rows.length, checkpoints: names.length, turns, steps },
    totals,
    sessions: rows.slice(0, SESSION_LIMIT),
    daily: [...byDay.values()].sort((left, right) => left.date.localeCompare(right.date)),
    models: [...byModel.values()].sort((left, right) => right.tokens - left.tokens),
    streak: { current, longest },
    peak: peak === null ? null : {
      sessionId: peak.id,
      title: peak.title,
      cwd: peak.cwd,
      tokens: peak.tokens,
    },
  };
}

/**
 * Create the loopback-only handler for the local statistics page.
 */
export function createUsageSummaryHandler(profileHome) {
  const dir = profileHome && join(profileHome, 'storages', 'session_projcache', 'sessions');
  const logs = profileHome && join(profileHome, 'sessions');
  const fileCache = new Map();

  let cached = null;
  let pending = null;
  const load = () => {
    if (cached !== null && Date.now() - cached.at < CACHE_TTL_MS) return Promise.resolve(cached.payload);
    if (pending === null) {
      pending = Promise.all([buildSummary(dir), logs ? buildDailyCache(logs, fileCache) : null])
        .then(([summary, cacheDaily]) => {
          const payload = { ...summary, cacheDaily };
          cached = { at: Date.now(), payload };
          return payload;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  };

  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      res.end();
      return;
    }
    if (!isLoopback(req.socket.remoteAddress)) {
      res.statusCode = 403;
      res.end();
      return;
    }
    const payload = await load();
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(payload));
  };
}
