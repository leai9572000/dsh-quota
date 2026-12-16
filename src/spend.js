// dsh-quota — 本地花费核算（宿主侧）。
//
// 为什么需要它：OpenCode Go 的用量接口只返回三个窗口的**整数百分比**，既没有按天数据，
// 也没有金额（`/zen/go/v1/usage/daily`、`/billing`、`/credits`、`/spend` 均为 404，
// 查询参数 window/granularity/period 一律被忽略；实测响应体只有
// `usage.<window>.{status,percent,resetsAt}` 三个键）。
//
// 所以「今天花了多少美刀」和「5.7% 这种小数」都只能自己算。
//
// 数据来源：DSH 自己的会话日志 `~/.dsh/sessions/**/session.jsonl.zstd`。
// 每个请求在 `request/header` 事件里带 `config.provider` / `config.model`，
// 紧随其后的 `assistant/chunk`（`chunk.type === "usage"`）带 provider 上报的精确 token 数：
// `inputTokens`（未命中缓存的输入）、`outputTokens`、`cacheReadTokens`。
// 按路由归因后只统计 OpenCode Go 的流量，再按 DeepSeek V4.1 Flash 在 Go 上的单价计价。
//
// 计价（USD / 1M tokens，来源 https://opencode.ai/docs/go/ 的 DeepSeek V4.1 Flash 行）：
//   低谷（Off-Peak）输入 0.15 / 输出 0.60 / 缓存读 0.003
//   高峰（Peak）    输入 0.30 / 输出 1.20 / 缓存读 0.006
// 高峰时段：UTC 周一至周五 01:00–04:00 与 06:00–10:00，其余（含周末）为低谷。
//
// 日志是**多帧 zstd**（每批追加一个帧）：Node 的 `zstdDecompressSync` 只解第一帧
// （实测只拿到开头 212 字节），所以这里按帧魔数切分后逐帧解压。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** 帧魔数（小端序的 0xFD2FB528）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 只统计这些路由：OpenCode Go 上的 DeepSeek V4.1 Flash。
 *
 * 为什么是两个：0.3.2 起改用 Harness 内置的 `opencode-go` 路由，自定义的
 * `opencode-go-v41` 已废弃；但历史会话日志里记的仍是旧路由名。两个都认，
 * 否则换路由那一刻起，「今天 / 本窗口」的金额会凭空掉一截。
 */
export const TRACKED_PROVIDERS = Object.freeze(['opencode-go', 'opencode-go-v41'])
/** 旧名保留：外部若仍引用它，行为不变（指向已废弃的自定义路由）。 */
export const TRACKED_PROVIDER = 'opencode-go-v41'
export const TRACKED_MODEL = 'deepseek-v4.1-flash'
/** 归因用的快速查表。 */
const TRACKED = new Set(TRACKED_PROVIDERS)

/** 单价表（USD / 1M tokens）。 */
const RATES = {
  deepseekV41Flash: {
    offPeak: { input: 0.15, output: 0.6, cacheRead: 0.003 },
    peak: { input: 0.3, output: 1.2, cacheRead: 0.006 },
  },
}

/**
 * Go 计划里 V4.1 Flash 的窗口预算（美元）。
 *
 * ⚠️ 这几个数字**只作为粗略参考**，不参与任何百分比计算 ——
 * 实测 rolling $0.89/12 = 7.4% 却与官方 6% 对不上，weekly 更是差了 50 多个
 * 百分点，说明预算基数与官方口径并不一致。界面因此只展示金额，不算百分比。
 */
export const V41_WINDOW_BUDGET_USD = { rolling: 12, weekly: 30, monthly: 60 }

/** Go 的窗口长度：rolling 5 小时、weekly 7 天、monthly 按上游重置时间走。 */
const ROLLING_WINDOW_MS = 5 * 60 * 60 * 1000
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 由官方窗口的重置时间反推该窗口的**起始时间**，让本机统计与官方同口径。
 *
 * 为什么必须这么做：官方 weekly 的重置时间是**下周一 00:00 UTC**，也就是
 * 自然周（周一到周日）；而本机原先用「最近 7 天」滑动窗口，会把上一周整周的
 * 消耗算进本周 —— 实测多算 6.6 天（159.5 小时），本机 56.4% 对官方 3%。
 * 两者口径不同，任何比较都无意义。
 *
 * 推导方式：重置时间减去一个窗口长度，就是这个窗口的起点。
 *   rolling  resetsAt - 5h
 *   weekly   resetsAt - 7d
 *   monthly  resetsAt - 1 个月（自然月，逐月回退并夹住月末溢出）
 *
 * @param resetsAt - 官方返回的重置时间（ISO 字符串或 epoch 毫秒）。
 * @param window - `'rolling'` / `'weekly'` / `'monthly'`。
 * @returns 起始时间（epoch 毫秒）；无法解析时返回 null（调用方回退到滑动窗口）。
 */
export function windowStartFrom(resetsAt, window) {
  const at = typeof resetsAt === 'number' ? resetsAt : Date.parse(String(resetsAt || ''))
  if (!Number.isFinite(at)) return null
  if (window === 'rolling') return at - ROLLING_WINDOW_MS
  if (window === 'weekly') return at - WEEK_MS
  if (window === 'monthly') {
    // 自然月回退：先把日期挪到上个月的同一日，再夹住月末溢出
    // （3/31 回退一个月不该落到 3/3）。
    const end = new Date(at)
    const targetMonth = end.getUTCMonth() - 1
    const day = end.getUTCDate()
    const shifted = new Date(Date.UTC(end.getUTCFullYear(), targetMonth, 1,
      end.getUTCHours(), end.getUTCMinutes(), end.getUTCSeconds(), end.getUTCMilliseconds()))
    // 下个月的 0 号 = 上个月最后一天，用来夹住日期。
    const lastDay = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate()
    shifted.setUTCDate(Math.min(day, lastDay))
    return shifted.getTime()
  }
  return null
}
/**
 * 该时刻是否处于高峰计价时段。
 *
 * @param ms - epoch 毫秒。
 * @returns 高峰返回 true。
 */
export function isPeakHour(ms) {
  const date = new Date(ms)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = date.getUTCHours()
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)
}

/**
 * 按一次请求的 token 用量计价。
 *
 * @param usage - `{ inputTokens, outputTokens, cacheReadTokens }`（缺省字段按 0 计）。
 * @param peak - 是否高峰时段。
 * @returns 美元金额。
 */
export function priceUsage(usage, peak) {
  const rate = peak ? RATES.deepseekV41Flash.peak : RATES.deepseekV41Flash.offPeak
  const input = Number(usage.inputTokens) || 0
  const output = Number(usage.outputTokens) || 0
  const cacheRead = Number(usage.cacheReadTokens) || 0
  return (input * rate.input + output * rate.output + cacheRead * rate.cacheRead) / 1e6
}

/**
 * 把一份多帧 zstd 缓冲区解成完整文本。
 *
 * @param buffer - 压缩内容。
 * @returns 解压后的 UTF-8 文本；坏帧跳过而不是整体失败。
 */
function decodeSessionLog(buffer) {
  const starts = []
  let cursor = 0
  while (cursor <= buffer.length - ZSTD_MAGIC.length) {
    const at = buffer.indexOf(ZSTD_MAGIC, cursor)
    if (at < 0) break
    starts.push(at)
    cursor = at + ZSTD_MAGIC.length
  }
  if (starts.length === 0) return ''

  let text = ''
  for (let index = 0; index < starts.length; index += 1) {
    const from = starts[index]
    const to = index + 1 < starts.length ? starts[index + 1] : buffer.length
    try {
      text += zlib.zstdDecompressSync(buffer.subarray(from, to)).toString('utf8')
    } catch {
      /* 追加写入可能留下半个帧：跳过它，其余帧照常累计 */
    }
  }
  return text
}

/**
 * 递归收集会话日志文件。
 *
 * @param root - `~/.dsh/sessions`。
 * @returns 文件绝对路径数组。
 */
function collectSessionFiles(roots) {
  const files = []
  /**
   * 递归查找会话目录，每个目录只取**一个**日志文件。
   *
   * 为什么要去重：DSH 从某个版本起改用 `session.v3.jsonl.zstd`，而它并非增量文件，
   * 而是同一会话的**全量重写版**——新旧两个文件的时间范围完全重叠。两个都读会把
   * 同一份用量算两遍（实测金额直接翻倍，周窗口因此高出约 1.5 倍）。
   *
   * 取舍：v3 更全（覆盖到更晚的时间），所以有 v3 就用 v3；只有完全没有 v3 的
   * 老会话才退回旧文件。
   *
   * @param root - `~/.dsh/sessions`。
   * @returns 文件绝对路径数组（每个会话目录最多一个）。
   */
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const v3 = path.join(dir, 'session.v3.jsonl.zstd')
    const legacy = path.join(dir, 'session.jsonl.zstd')
    const hasV3 = fs.existsSync(v3)
    const hasLegacy = fs.existsSync(legacy)
    if (hasV3 || hasLegacy) {
      // 这是一个会话目录：只取一个文件，不再往下递归。
      files.push(hasV3 ? v3 : legacy)
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name))
    }
  }
  for (const root of roots) walk(root)
  return files
}

/** 一个统计窗口：起算时间 + 美元/次数/token 累计。 */
function makeBucket(since) {
  return { since, costUsd: 0, attempts: 0, peakAttempts: 0, input: 0, output: 0, cacheRead: 0 }
}

/**
 * 把一次请求的用量累加进所有窗口。
 *
 * 抽出来是因为两种日志格式（旧 `assistant/chunk` 与 v3 `assistant/message`）
 * 都要用它，避免同一段累加逻辑写两遍而走样。
 *
 * @param buckets - 四个窗口的累加器。
 * @param at - 该次用量的时间（epoch 毫秒）。
 * @param cost - 已按高峰/低谷计价好的美元金额。
 * @param usage - `{ inputTokens, outputTokens, cacheReadTokens }`。
 */
function accumulate(buckets, at, cost, usage) {
  const peak = isPeakHour(at)
  for (const bucket of Object.values(buckets)) {
    if (at < bucket.since) continue
    bucket.costUsd += cost
    bucket.attempts += 1
    if (peak) bucket.peakAttempts += 1
    bucket.input += Number(usage.inputTokens) || 0
    bucket.output += Number(usage.outputTokens) || 0
    bucket.cacheRead += Number(usage.cacheReadTokens) || 0
  }
}

/**
 * 统计本机在若干时间窗口内的 OpenCode Go / V4.1 Flash 花费与 token 用量。
 *
 * 一次扫描同时算出四个窗口：今日（本地 00:00 起）、最近 5 小时、最近 7 天、本月。
 * 数值是**按单价表本地计价**的估算，不等于 OpenCode 控制台的账单口径；
 * 只覆盖本机 DSH 的流量，其它客户端（OpenCode CLI/TUI 等）不计入。
 *
 * @param options - `{ sessionsRoot, now, trackedProviders }`；`trackedProviders` 缺省用
 *   {@link TRACKED_PROVIDERS}，多账号配置可把第二个账号的 provider 路由并进来。
 * @returns `{ now, today, rolling5h, weekly, monthly, scannedFiles }`。
 */
export function summarizeSpend(options) {
  const now = options && Number.isFinite(options.now) ? options.now : Date.now()
  const tracked =
    options && Array.isArray(options.trackedProviders) && options.trackedProviders.length > 0
      ? new Set(options.trackedProviders.filter((provider) => typeof provider === 'string' && provider.length > 0))
      : TRACKED
  // 需要统计的 sessions 根目录（可以有多个）。
  //
  // 为什么不止一个：备用实例（rescue）用独立的 DSH_HOME（`~/.dsh-rescue/home`），
  // 它产生的用量记在那边的会话日志里。只扫主实例会漏掉这部分 —— 实测漏掉
  // 过 67 次调用。所以这里把所有存在的实例目录都收集起来一起扫。
  const sessionsRoots = (() => {
    if (options && options.sessionsRoot) {
      return Array.isArray(options.sessionsRoot) ? options.sessionsRoot : [options.sessionsRoot]
    }
    const home = process.env.HOME || ''
    const roots = []
    const primary = process.env.DSH_HOME || path.join(home, '.dsh')
    roots.push(path.join(primary, 'sessions'))
    // 约定的备用实例位置；不存在就自动跳过（collectSessionFiles 对缺失目录是宽容的）。
    if (home) roots.push(path.join(home, '.dsh-rescue', 'home', 'sessions'))
    return roots
  })()

  const dayStart = new Date(now)
  dayStart.setHours(0, 0, 0, 0)

  // 起算时间：
  //   today     本地 00:00
  //   rolling5h 最近 5 小时（与官方 resetsAt - 5h 天然一致）
  //   weekly    官方 resetsAt 反推（自然周）；拿不到官方时间才回退滑动 7 天
  //   monthly   官方 resetsAt 反推（自然月）；拿不到则回退本地月初
  //
  // 为什么要让调用方传入官方窗口时间：官方 weekly 是自然周、monthly 是自然月，
  // 而滑动 7 天 / 本地月初与它们并不等价，直接比较会得出荒谬结论。
  const official = (options && options.officialWindows) || null
  const aligned = (name, fallback) => {
    const w = official && official[name]
    const start = w ? windowStartFrom(w.resetsAt, name) : null
    return start === null ? fallback : start
  }
  // 「本月」的回退起点：本地当月 1 日 00:00。
  // 注意不能拿 dayStart 冒充 —— 那是今天 0 点，会让「本月」退化成「今天」。
  const monthStart = new Date(now)
  monthStart.setDate(1)
  monthStart.setHours(0, 0, 0, 0)
  const buckets = {
    today: makeBucket(dayStart.getTime()),
    rolling5h: makeBucket(now - ROLLING_WINDOW_MS),
    weekly: makeBucket(aligned('weekly', now - WEEK_MS)),
    monthly: makeBucket(aligned('monthly', monthStart.getTime())),
  }
  // rolling 也优先对齐官方：官方 5 小时窗口的起点可能因会话延长而略早于 now-5h。
  const rollingAligned = aligned('rolling', now - ROLLING_WINDOW_MS)
  if (rollingAligned < buckets.rolling5h.since) buckets.rolling5h.since = rollingAligned

  // 最早的起算点：早于它的文件一定没有任何窗口的数据，可以直接跳过。
  const earliest = Math.min(
    buckets.today.since,
    buckets.rolling5h.since,
    buckets.weekly.since,
    buckets.monthly.since,
  )

  // 统计到的最新用量事件时间（epoch 毫秒），0 表示没扫到任何用量。
  let latestEventAt = 0
  const files = collectSessionFiles(sessionsRoots)
  for (const file of files) {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      continue
    }
    if (stat.mtimeMs < earliest) continue

    let buffer
    try {
      buffer = fs.readFileSync(file)
    } catch {
      continue
    }
    const text = decodeSessionLog(buffer)
    if (text === '') continue

    let route = null
    for (const line of text.split('\n')) {
      if (line === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      // 旧格式：request/header 建立路由，随后的 assistant/chunk 带 usage。
      if (event.type === 'request/header') {
        const config = event.data && event.data.header ? event.data.header.config : null
        route = config ? { provider: config.provider, model: config.model } : null
        continue
      }

      // ── 新格式（session.v3.jsonl.zstd）──────────────────────────────────
      // v3 把 usage 提到了事件顶层 `data.usage`，路由信息则内联在
      // `data.message.source.{provider,model}`。注意：
      //   · 不能用 `data.stream[].chunk.usage` —— 那是同一份数据的副本，
      //     读它会让金额翻倍；
      //   · provider 取自事件自身，不依赖前面是否出现过 request/header
      //     （v3 里 request/header 极少）。
      if (event.type === 'assistant/message') {
        const usage = event.data ? event.data.usage : null
        if (!usage) continue
        if (typeof event.time !== 'number') continue
        const message = event.data ? event.data.message : null
        const source = message && message.source ? message.source : null
        if (!source || !tracked.has(source.provider)) continue
        if (event.time > latestEventAt) latestEventAt = event.time
        accumulate(buckets, event.time, priceUsage(usage, isPeakHour(event.time)), usage)
        continue
      }

      // 旧格式的 usage 载体。
      if (event.type !== 'assistant/chunk') continue
      const chunk = event.data ? event.data.chunk : null
      if (!chunk || chunk.type !== 'usage') continue
      if (route === null || !tracked.has(route.provider)) continue
      if (typeof event.time !== 'number') continue
      // 记录统计到的最新用量时间，供界面判断数据新鲜度。
      if (event.time > latestEventAt) latestEventAt = event.time

      accumulate(buckets, event.time, priceUsage(chunk.usage || {}, isPeakHour(event.time)), chunk.usage || {})
    }
  }

  const shape = (bucket) => ({
    since: new Date(bucket.since).toISOString(),
    costUsd: Number(bucket.costUsd.toFixed(6)),
    attempts: bucket.attempts,
    peakAttempts: bucket.peakAttempts,
    tokens: { input: bucket.input, output: bucket.output, cacheRead: bucket.cacheRead },
  })

  return {
    now: new Date(now).toISOString(),
    today: shape(buckets.today),
    rolling5h: shape(buckets.rolling5h),
    weekly: shape(buckets.weekly),
    monthly: shape(buckets.monthly),
    scannedFiles: files.length,
    /**
     * 统计到的最新一条用量事件的时间（epoch 毫秒）。
     *
     * 为什么需要它：DSH 是**攒批**写会话日志的，当前正在进行的会话最新数据
     * 可能落后几分钟到几十分钟。不了解这一点，就会把「本机数字比官方小」
     * 误当成插件算错。界面据此判断新鲜度，滞后的窗口不再冒充精确值。
     */
    latestEventAt,
  }
}

/**
 * 兼容入口：只要"今天"这一块时用它。
 *
 * @param options - 同 {@link summarizeSpend}。
 * @returns 今日统计（含 attempts/tokens），并附带各窗口以便复用同一次扫描。
 */
export function summarizeTodaySpend(options) {
  const all = summarizeSpend(options)
  return { ...all.today, windows: { rolling5h: all.rolling5h, weekly: all.weekly, monthly: all.monthly } }
}
