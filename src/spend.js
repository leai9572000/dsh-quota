// dsh-quota — 本地花费核算（宿主侧）。
//
// 为什么需要它：OpenCode Go 的用量接口只返回三个窗口的**整数百分比**，没有按天、
// 按账号或按请求明细；金额与 token 只能在本地算。
//
// 数据来源：DSH 自己的会话日志 `~/.dsh/sessions/**/session*.jsonl.zstd`。
// 当前 DSH 写的是 `session.v4.jsonl.zstd`，同一会话目录里还可能有历史的 v3 或
// 无版本号日志：**每个会话目录只读版本最高的那一个文件**，否则同一批请求会重复累计。
//
// 每次模型响应在 `assistant/message` 里带 `data.usage`：
//   inputTokens（未命中缓存的输入）、outputTokens、cacheReadTokens
// 路由取自 `data.message.source.provider`（旧 v3 格式相同；更老格式看 request/header）。
//
// 按路由分别累计到对应账号，再按 DeepSeek V4.1 Flash 的官方单价计价（USD / 1M tokens）：
//   低谷（Off-Peak）输入 0.15 / 输出 0.60 / 缓存读 0.003
//   高峰（Peak）    输入 0.30 / 输出 1.20 / 缓存读 0.006
// 高峰时段：UTC 周一至周五 01:00–04:00 与 06:00–10:00，其余（含周末）为低谷。
//
// 日志是**多帧 zstd**（每批追加一个帧）：Node 的 zstdDecompressSync 只解第一帧，
// 所以这里按帧魔数切分后逐帧解压。

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

/** 帧魔数（小端序的 0xFD2FB528）。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 旧版默认跟踪的路由。
 *
 * 0.3.2 起 Harness 内置 `opencode-go`，自定义 `opencode-go-v41` 已废弃；历史会话
 * 仍可能记着旧名。新版按账号配置的 provider 归因，这两个常量只作旧配置兜底。
 */
export const TRACKED_PROVIDERS = Object.freeze(['opencode-go', 'opencode-go-v41'])
/** 旧名保留：外部若仍引用它，行为不变（指向已废弃的自定义路由）。 */
export const TRACKED_PROVIDER = 'opencode-go-v41'
export const TRACKED_MODEL = 'deepseek-v4.1-flash'

/** 单价表（USD / 1M tokens），已与官方 models 元数据核对。 */
const RATES = {
  deepseekV41Flash: {
    offPeak: { input: 0.15, output: 0.6, cacheRead: 0.003 },
    peak: { input: 0.3, output: 1.2, cacheRead: 0.006 },
  },
}

/**
 * Go 计划里 DeepSeek V4.1 Flash 的月额度与三个窗口的占比。
 *
 * 官方 models 元数据当前给的是 `go.monthly_usage.go = 100`；5 小时窗口是月额度的
 * 20%，周窗口是 50%，月窗口是 100%。这些值只用于估算「账号官方总量」，最终展示
 * 仍以 `/usage` 返回的官方整数百分比为准。
 */
export const V41_MONTHLY_ALLOWANCE_USD = 100
export const V41_WINDOW_FRACTIONS = Object.freeze({ rolling: 0.2, weekly: 0.5, monthly: 1 })
/** 兼容旧调用方：按默认 Go 月额度 $100 算出的三个窗口额度。 */
export const V41_WINDOW_BUDGET_USD = Object.freeze({ rolling: 20, weekly: 50, monthly: 100 })

/** Go 的窗口长度：rolling 5 小时、weekly 7 天、monthly 按上游重置时间走。 */
const ROLLING_WINDOW_MS = 5 * 60 * 60 * 1000
const WEEK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 由官方窗口的重置时间反推该窗口的**起始时间**，让本机统计与官方同口径。
 *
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
    const end = new Date(at)
    const targetMonth = end.getUTCMonth() - 1
    const day = end.getUTCDate()
    const shifted = new Date(Date.UTC(end.getUTCFullYear(), targetMonth, 1,
      end.getUTCHours(), end.getUTCMinutes(), end.getUTCSeconds(), end.getUTCMilliseconds()))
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

/** 会话日志文件名：`session.jsonl.zstd` / `session.v3.jsonl.zstd` / `session.v4.jsonl.zstd`… */
const SESSION_FILE = /^session(?:\.v(\d+))?\.jsonl\.zstd$/

/**
 * 递归收集会话日志文件。
 *
 * 每个会话目录只取版本号最高的一个日志：v4 是当前的全量重写版，v3 是旧的全量版，
 * 无版本号的是更早的旧文件。它们的时间范围互相重叠，同时读会把同一请求算多次。
 *
 * @param roots - 会话根目录数组。
 * @returns 文件绝对路径数组。
 */
function collectSessionFiles(roots) {
  const files = []
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const candidates = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = SESSION_FILE.exec(entry.name)
      if (!match) continue
      candidates.push({ name: entry.name, version: match[1] ? Number(match[1]) : 1 })
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.version - a.version)
      files.push(path.join(dir, candidates[0].name))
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
 * 把一次请求的用量累加进该账号的所有窗口。
 *
 * @param buckets - 该账号的五个窗口累加器。
 * @param at - 该次用量的时间（epoch 毫秒）。
 * @param cost - 已按高峰/低谷计价好的美元金额。
 * @param usage - `{ inputTokens, outputTokens, cacheReadTokens }`。
 * @param peak - 该时刻是否高峰。
 */
function accumulate(buckets, at, cost, usage, peak) {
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

/** 把原始累加器转成可序列化形状。 */
function shape(bucket) {
  return {
    since: new Date(bucket.since).toISOString(),
    costUsd: Number(bucket.costUsd.toFixed(6)),
    attempts: bucket.attempts,
    peakAttempts: bucket.peakAttempts,
    tokens: {
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      total: bucket.input + bucket.output + bucket.cacheRead,
    },
  }
}

/** 把多个原始累加器相加，用于兼容旧接口的全局合计。 */
function sumBuckets(buckets) {
  const first = buckets[0]
  const total = makeBucket(first ? first.since : 0)
  if (first) {
    let earliest = first.since
    for (const bucket of buckets) if (bucket.since < earliest) earliest = bucket.since
    total.since = earliest
  }
  for (const bucket of buckets) {
    total.costUsd += bucket.costUsd
    total.attempts += bucket.attempts
    total.peakAttempts += bucket.peakAttempts
    total.input += bucket.input
    total.output += bucket.output
    total.cacheRead += bucket.cacheRead
  }
  return total
}

const WINDOW_KEYS = ['today', 'todayUtc', 'rolling5h', 'weekly', 'monthly']

/**
 * 按账号/provider 路由统计本机的 OpenCode Go / V4.1 Flash 花费与 token 用量。
 *
 * 一次扫日志同时给出：
 *   · 每个账号：today（本地自然日）、todayUtc（UTC 日，用于对齐后台导出）、
 *     rolling5h / weekly / monthly（各自对齐该账号的官方 resetsAt）；
 *   · 顶层合计：today / rolling5h / weekly / monthly（兼容旧调用方）。
 *
 * 金额是**按官方单价表在本机估算**的，不是 OpenCode 账单；只覆盖本机 DSH 日志，
 * 其他电脑、其他客户端和其它人的用量不在本机统计里。
 *
 * @param options - `{ sessionsRoot?, sessionsRoots?, now?, trackedProviders?,
 *   accounts?: [{ id, providers: string[] }], officialWindowsByAccount? }`。
 *   `accounts` 不传时退回旧行为：把所有 trackedProviders 合并成一个总数。
 * @returns 统计结果；`byAccount[accountId]` 是分账号数据。
 */
export function summarizeSpend(options) {
  const now = options && Number.isFinite(options.now) ? options.now : Date.now()

  const defs = []
  const rawAccounts = options && Array.isArray(options.accounts) ? options.accounts : null
  if (rawAccounts !== null) {
    for (const raw of rawAccounts) {
      if (!raw || typeof raw !== 'object') continue
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      if (!id) continue
      const providers = []
      if (Array.isArray(raw.providers)) {
        for (const provider of raw.providers) {
          if (typeof provider === 'string' && provider.length > 0 && !providers.includes(provider)) {
            providers.push(provider)
          }
        }
      }
      defs.push({ id, providers })
    }
  }
  if (defs.length === 0) {
    const tracked =
      options && Array.isArray(options.trackedProviders) && options.trackedProviders.length > 0
        ? options.trackedProviders.filter((provider) => typeof provider === 'string' && provider.length > 0)
        : [...TRACKED_PROVIDERS]
    defs.push({ id: '__all__', providers: tracked.length > 0 ? [...new Set(tracked)] : [...TRACKED_PROVIDERS] })
  }

  const sessionsRoots = (() => {
    if (options && Array.isArray(options.sessionsRoots) && options.sessionsRoots.length > 0) {
      return [...new Set(options.sessionsRoots)]
    }
    if (options && options.sessionsRoot) {
      return Array.isArray(options.sessionsRoot) ? options.sessionsRoot : [options.sessionsRoot]
    }
    const home = process.env.HOME || ''
    const roots = []
    const primary = process.env.DSH_HOME || path.join(home, '.dsh')
    roots.push(path.join(primary, 'sessions'))
    // 约定的备用实例位置；不存在就自动跳过。
    if (home) roots.push(path.join(home, '.dsh-rescue', 'home', 'sessions'))
    return [...new Set(roots)]
  })()

  const localDay = new Date(now)
  localDay.setHours(0, 0, 0, 0)
  const utcDay = new Date(now)
  const utcDayStart = Date.UTC(utcDay.getUTCFullYear(), utcDay.getUTCMonth(), utcDay.getUTCDate())
  // 「本月」的回退起点：本地当月 1 日 00:00（不能拿 dayStart 冒充）。
  const localMonth = new Date(now)
  localMonth.setDate(1)
  localMonth.setHours(0, 0, 0, 0)

  const officialByAccount =
    options && options.officialWindowsByAccount && typeof options.officialWindowsByAccount === 'object'
      ? options.officialWindowsByAccount
      : {}

  const stateByProvider = new Map()
  const states = defs.map((def) => {
    const official = officialByAccount[def.id] || {}
    const aligned = (name, fallback) => {
      const raw = official[name]
      const resetsAt = raw && typeof raw === 'object' ? raw.resetsAt : raw
      const start = windowStartFrom(resetsAt, name)
      return start === null ? fallback : start
    }
    const buckets = {
      today: makeBucket(localDay.getTime()),
      todayUtc: makeBucket(utcDayStart),
      // 官方 rolling 窗口的 resetsAt 可能比 now−5h 更晚（窗口刚启动）：必须用官方
      // 起点，否则会把窗口开始前的流量算进来。窗口未开始时起点就是 now。
      rolling5h: makeBucket(aligned('rolling', now - ROLLING_WINDOW_MS)),
      weekly: makeBucket(aligned('weekly', now - WEEK_MS)),
      monthly: makeBucket(aligned('monthly', localMonth.getTime())),
    }
    const state = { id: def.id, buckets }
    for (const provider of def.providers) {
      if (!stateByProvider.has(provider)) stateByProvider.set(provider, state)
    }
    return state
  })

  let earliest = Infinity
  for (const state of states) {
    for (const bucket of Object.values(state.buckets)) {
      if (bucket.since < earliest) earliest = bucket.since
    }
  }
  if (!Number.isFinite(earliest)) earliest = 0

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
      // 最老格式：request/header 建立路由，随后的 assistant/chunk 带 usage。
      if (event.type === 'request/header') {
        const config = event.data && event.data.header ? event.data.header.config : null
        route = config ? { provider: config.provider, model: config.model } : null
        continue
      }

      // v3 / v4：usage 在事件顶层 data.usage，路由内联在 data.message.source。
      // v4 与旧 v3 在这一层结构相同；只读这个字段，不能再读 stream 里的副本。
      if (event.type === 'assistant/message') {
        const data = event.data || {}
        const usage = data.usage
        if (!usage || typeof event.time !== 'number') continue
        const source = data.message && data.message.source ? data.message.source : null
        if (!source || typeof source.provider !== 'string') continue
        const state = stateByProvider.get(source.provider)
        if (!state) continue
        if (event.time > latestEventAt) latestEventAt = event.time
        const peak = isPeakHour(event.time)
        accumulate(state.buckets, event.time, priceUsage(usage, peak), usage, peak)
        continue
      }

      // 旧格式的 usage 载体。
      if (event.type !== 'assistant/chunk') continue
      const chunk = event.data ? event.data.chunk : null
      if (!chunk || chunk.type !== 'usage') continue
      if (route === null || typeof route.provider !== 'string') continue
      const state = stateByProvider.get(route.provider)
      if (!state) continue
      if (typeof event.time !== 'number') continue
      if (event.time > latestEventAt) latestEventAt = event.time
      const usage = chunk.usage || {}
      const peak = isPeakHour(event.time)
      accumulate(state.buckets, event.time, priceUsage(usage, peak), usage, peak)
    }
  }

  const byAccount = {}
  for (const state of states) {
    byAccount[state.id] = Object.fromEntries(
      WINDOW_KEYS.map((key) => [key, shape(state.buckets[key])]),
    )
  }

  const aggregate = {}
  for (const key of WINDOW_KEYS) {
    aggregate[key] = shape(sumBuckets(states.map((state) => state.buckets[key])))
  }

  return {
    now: new Date(now).toISOString(),
    today: aggregate.today,
    todayUtc: aggregate.todayUtc,
    rolling5h: aggregate.rolling5h,
    weekly: aggregate.weekly,
    monthly: aggregate.monthly,
    byAccount,
    scannedFiles: files.length,
    /** 统计到的最新一条用量事件时间（epoch 毫秒）；0 表示没扫到任何跟踪路由的用量。 */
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
  return {
    ...all.today,
    windows: { rolling5h: all.rolling5h, weekly: all.weekly, monthly: all.monthly },
    byAccount: all.byAccount,
    latestEventAt: all.latestEventAt,
  }
}
