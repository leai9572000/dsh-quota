// dsh-quota — 宿主端（Host half）。
//
// 目的：在 Web GUI 里显示各 OpenCode Go 渠道的订阅额度，并把本机我的用量与
// 「其他人」的用量分开估算。
//
// 数据来源（每条都可缺失，缺失即优雅降级，不报错、不阻塞）：
//   OpenCode Go 额度 —— GET https://opencode.ai/zen/go/v1/usage
//                  返回 rolling(5h) / weekly / monthly 三个窗口的整数 percent + resetsAt。
//                  这是账号（workspace）级别的总额度消耗，鉴权用各账号的凭据。
//   OpenCode 用量导出 —— GET https://opencode.ai/console/api/v2/usage/export?range=7d
//                  需要 key 有 usage:read。按 UTC 日、成员/服务账号、模型给出精确
//                  的 token 与 cost_usd；用于把「今日」后台总量拆成本机我 / 其他人。
//                  只取 DeepSeek V4.1 Flash 的汇总数字，不把 CSV 明细交给浏览器。
//   OpenCode 模型目录 —— GET https://opencode.ai/inference/go/v1/models
//                  读取 DeepSeek V4.1 Flash 的 Go 月额度（当前 $100），用于把官方
//                  整数百分比换算成估算美元；失败时回退到 $100。
//   本机花费 —— spend.js 从本地会话日志（v4 / v3 / 旧格式）按 provider 路由归因，
//              一次扫描同时给出每个账号的今日 / 5 小时 / 每周 / 本月统计。
//
// 拆分口径：
//   官方窗口（5 小时 / 本周 / 本月）：
//     本机我 = 本地 DSH 会话日志中走该账号 provider 路由的请求（按官方单价估算）；
//     其他人 = 账号官方总量 − 本机我（整数百分比取整，故为估算）。
//   今日（有 usage:read）：
//     我 = 当前 key 对应服务账号/成员的导出组；其他人 = 同 workspace 其他组的导出；
//     两者直接取官方数据，不再把「导出 − 日志」的落盘时差混进其他人。
//   今日（没有 usage:read）：
//     我 = 本机会话估算；今日其他人无法拆分（显示 — 并提示授权），窗口估算照常展示。
//
// 本机端点（浏览器同源访问）：
//   GET  /__dsh-quota/state    读取缓存快照（60 秒刷新）
//   POST /__dsh-quota/refresh  强制刷新
//   GET  /__dsh-quota/usage-summary  本机会话用量统计
//
// 安全边界：
//   * API key 只在宿主进程中解析与使用，绝不进入响应体、日志或客户端代码；
//   * 上游错误只暴露粗粒度状态，不回显原始响应体；导出 CSV 的用户名/明细不返回；
//   * 浏览器端只访问本机同源端点。

import {
  TRACKED_MODEL,
  TRACKED_PROVIDERS,
  V41_MONTHLY_ALLOWANCE_USD,
  V41_WINDOW_FRACTIONS,
  summarizeSpend,
} from './spend.js'
import { createUsageSummaryHandler, USAGE_SUMMARY_PATH } from './usage-stats.js'

export const name = 'dsh-quota'

/** 没有配置 accounts 时的旧单账号行为（`OPENCODE_API_KEY`）。 */
const DEFAULT_ACCOUNTS = [{ id: 'default', label: '我的', credentialRef: 'OPENCODE_API_KEY' }]

const PLAN_ALIASES = {
  go: 'go',
  'go-plus': 'go-plus',
  plus: 'go-plus',
  'go-teams': 'go-teams',
  teams: 'go-teams',
}

/** 模型目录不可用时的兜底：Go 各计划下 DeepSeek V4.1 Flash 的月额度（美元）。 */
const FALLBACK_MONTHLY_USAGE = { go: 100, 'go-plus': 200, 'go-teams': 105 }

/**
 * 把 profile 里 `dsh-quota` 的配置归一成可用账号列表。
 *
 * 配置面（全部可选，配置在 profile 的 cordis.patch.yml 的 dsh-quota 行里）：
 *   accounts: [{ id, label, credentialRef, provider?, plan?, monthlyAllowanceUsd? }]
 *   defaultAccountId: string
 *
 * 没有 accounts 时与旧版一样，只读 `OPENCODE_API_KEY`。
 * 缺 id / 缺 credentialRef / 重复 id 的条目直接跳过；跳过之后没有可用账号时
 * 回退到默认账号，避免一条配置笔误让整个额度面板消失。
 *
 * `provider` 是本地 DSH 路由名，用来把会话日志里的用量归到该账号。`plan` 可选
 * `go` / `go-plus` / `go-teams`（默认 go），`monthlyAllowanceUsd` 可覆盖官方目录里的
 * 月额度金额，适配未来套餐调整。
 *
 * @param config - dsh-quota 行的原始配置。
 * @returns `{ accounts, defaultAccountId, trackedProviders }`。
 */
function resolveQuotaConfig(config) {
  const accounts = []
  const seen = new Set()
  const rawAccounts = config && Array.isArray(config.accounts) ? config.accounts : null
  if (rawAccounts !== null) {
    for (const raw of rawAccounts) {
      if (!raw || typeof raw !== 'object') continue
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      const credentialRef = typeof raw.credentialRef === 'string' ? raw.credentialRef.trim() : ''
      if (!id || !credentialRef || seen.has(id)) continue
      seen.add(id)
      const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id
      const account = { id, label, credentialRef, providers: [] }
      if (typeof raw.provider === 'string' && raw.provider.trim()) {
        account.provider = raw.provider.trim()
        account.providers.push(account.provider)
      }
      if (typeof raw.plan === 'string' && raw.plan.trim()) {
        account.plan = PLAN_ALIASES[raw.plan.trim()] || raw.plan.trim()
      }
      const allowance = Number(raw.monthlyAllowanceUsd)
      if (Number.isFinite(allowance) && allowance > 0) account.monthlyAllowanceUsd = allowance
      accounts.push(account)
    }
  }
  if (accounts.length === 0) {
    accounts.push({ ...DEFAULT_ACCOUNTS[0], providers: [] })
  }

  const wanted = config && typeof config.defaultAccountId === 'string' ? config.defaultAccountId : null
  const defaultAccountId = accounts.some((account) => account.id === wanted) ? wanted : accounts[0].id
  const defaultAccount = accounts.find((account) => account.id === defaultAccountId) || accounts[0]

  // 本机流量归因：优先按每个账号显式声明的 provider；没有任何 provider 时回到旧版
  // 默认跟踪集合。旧路由 opencode-go-v41 没有显式归属时并到 opencode-go 那个账号，
  // 避免升级后历史会话的金额突然消失。
  const claimed = new Set()
  for (const account of accounts) for (const provider of account.providers) claimed.add(provider)
  if (claimed.size === 0) {
    defaultAccount.providers.push(...TRACKED_PROVIDERS)
    for (const provider of TRACKED_PROVIDERS) claimed.add(provider)
  } else {
    for (const provider of TRACKED_PROVIDERS) {
      if (claimed.has(provider)) continue
      let target = null
      if (provider === 'opencode-go-v41') {
        target = accounts.find((account) => account.provider === 'opencode-go') || null
      }
      if (!target && defaultAccount.providers.length === 0) target = defaultAccount
      if (!target) continue
      target.providers.push(provider)
      claimed.add(provider)
    }
  }

  return { accounts, defaultAccountId, trackedProviders: [...claimed] }
}

/**
 * webServer 是软依赖：通过 ctx.get / ctx.inject 惰性获取，
 * 这样即使服务缺失插件也只是空转，不会让整个 web 启动检查失败。
 *
 * connection 是**信任栅栏**依赖：自 0.3.0 起自定义路由先用它的
 * requestRejection(req) 拒绝伪造 Host/Origin 与未认证请求。
 */
export const inject = ['connection']

const ROUTE_PREFIX = '/__dsh-quota'
const CACHE_TTL_MS = 60 * 1000
const UPSTREAM_TIMEOUT_MS = 12 * 1000

const OPENCODE_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const USAGE_EXPORT_URL = 'https://opencode.ai/console/api/v2/usage/export?range=7d'
const CONSOLE_ME_URL = 'https://opencode.ai/console/api/v2/me'
const MODEL_CATALOG_URL = 'https://opencode.ai/inference/go/v1/models'

// --- 小工具 ------------------------------------------------------------------

function logLine(ctx, message) {
  try {
    if (ctx && ctx.logger && typeof ctx.logger.info === 'function') ctx.logger.info(message)
  } catch {
    /* 日志失败绝不影响主流程 */
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 解析一个凭据引用：优先走 ctx.credentials（DSH 凭据服务，支持 env / 文件 / 项目层），
 * 拿不到再退回进程环境变量。只返回值本身，绝不写日志。
 *
 * @param ctx - cordis 上下文。
 * @param ref - 形如 `OPENCODE_API_KEY` 的引用名。
 * @returns 凭据值，或 undefined。
 */
async function resolveSecret(ctx, ref) {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(ref)
      if (resolved && typeof resolved.value === 'string' && resolved.value.trim().length > 0) {
        return resolved.value.trim()
      }
      // 凭据服务明确回答"没有"，就不再猜环境变量，避免绕过用户的凭据配置。
      return undefined
    } catch {
      /* 凭据服务不可用或引用非法：退回环境变量 */
    }
  }
  const fromEnv = process.env[ref]
  return typeof fromEnv === 'string' && fromEnv.trim().length > 0 ? fromEnv.trim() : undefined
}

/** 只保留可解析的时间戳（ISO 字符串）。 */
function isoOrNull(value) {
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function percentOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

/** 把上游错误统一成粗粒度状态，避免把响应正文带到客户端。 */
function classifyFailure(response) {
  if (response.status === 401 || response.status === 403) {
    return { status: 'unauthorized', httpStatus: response.status, httpCode: response.status }
  }
  return { status: 'upstream-error', httpStatus: response.status, httpCode: response.status }
}

function classifyThrow(error) {
  const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError')
  return { status: timedOut ? 'timeout' : 'unreachable', httpCode: null }
}

/**
 * 从响应体里提炼「业务层错误」（有些额度接口失败时仍返回 HTTP 200）。
 * 只回显一小段厂商错误文本（截断到 120 字），不回显完整响应体。
 */
function businessError(data) {
  if (!data || typeof data !== 'object') return ''
  if (data.success === false || data.ok === false) {
    return String(data.msg || data.message || data.error || 'success=false').slice(0, 120)
  }
  const code = Number(data.code)
  if (Number.isFinite(code) && code !== 0 && code !== 200 && data.msg) {
    return String(data.msg).slice(0, 120)
  }
  if (typeof data.error === 'string' && data.error) return data.error.slice(0, 120)
  if (data.error && typeof data.error === 'object' && data.error.message) {
    return String(data.error.message).slice(0, 120)
  }
  return ''
}

function roundUsd(value) {
  return Number(value.toFixed(6))
}

// --- 模型目录：额度预算 --------------------------------------------------------

let modelCatalogCache = null // { at, ttl, value }
const MODEL_CATALOG_OK_TTL_MS = 6 * 60 * 60 * 1000
const MODEL_CATALOG_FAIL_TTL_MS = 5 * 60 * 1000

/**
 * 读取各 Go 计划下 V4.1 Flash 的月额度（美元）。公开模型目录不可用时回退默认值。
 * 只缓存两级字段，不保留整份目录。
 */
async function readMonthlyUsageByPlan(ctx) {
  if (modelCatalogCache !== null && Date.now() - modelCatalogCache.at < modelCatalogCache.ttl) {
    return modelCatalogCache.value
  }
  let value = { ...FALLBACK_MONTHLY_USAGE }
  let ttl = MODEL_CATALOG_FAIL_TTL_MS
  try {
    const response = await fetch(MODEL_CATALOG_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    if (response.ok) {
      const payload = await response.json()
      const list = Array.isArray(payload)
        ? payload
        : payload && Array.isArray(payload.data)
          ? payload.data
          : payload && Array.isArray(payload.models)
            ? payload.models
            : null
      const model = list ? list.find((item) => item && item.id === TRACKED_MODEL) : null
      const raw = model && model.go && model.go.monthly_usage
      if (raw && typeof raw === 'object') {
        const next = {}
        for (const [plan, amount] of Object.entries(raw)) {
          const numeric = Number(amount)
          if (amount !== null && Number.isFinite(numeric) && numeric > 0) next[plan] = numeric
        }
        if (Object.keys(next).length > 0) {
          value = next
          ttl = MODEL_CATALOG_OK_TTL_MS
        }
      }
    }
  } catch {
    /* 网络失败走默认值 */
  }
  modelCatalogCache = { at: Date.now(), ttl, value }
  return value
}

function resolveMonthlyAllowance(account, usageByPlan) {
  if (Number.isFinite(account.monthlyAllowanceUsd) && account.monthlyAllowanceUsd > 0) {
    return account.monthlyAllowanceUsd
  }
  const plan = account.plan || 'go'
  const fromCatalog = usageByPlan && usageByPlan[plan]
  if (Number.isFinite(fromCatalog) && fromCatalog > 0) return fromCatalog
  return V41_MONTHLY_ALLOWANCE_USD
}

// --- 上游：OpenCode Go 额度 ---------------------------------------------------

/** 把上游 `usage.<window>` 归一化；结构不符返回 null。 */
function normalizeOfficialWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const percent = percentOrNull(raw.percent)
  if (percent === null) return null
  return {
    percent,
    resetsAt: isoOrNull(raw.resetsAt),
    status: typeof raw.status === 'string' ? raw.status : null,
  }
}

/**
 * 读取一个账号的 OpenCode Go 额度。只取 percent / resetsAt / status。
 *
 * @param apiKey - 凭据值（绝不外传）。
 * @returns `{ status:'ok', windows }` 或失败状态。
 */
async function fetchGoUsage(apiKey) {
  let response
  try {
    response = await fetch(OPENCODE_USAGE_URL, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: 'application/json',
        // Go 官方要求编码代理流量带自己的会话标识。
        'x-opencode-session': 'dsh-quota/dsh',
      },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (error) {
    return classifyThrow(error)
  }

  if (!response.ok) return classifyFailure(response)

  let payload
  try {
    payload = await response.json()
  } catch {
    return { status: 'bad-payload' }
  }

  const bizError = businessError(payload)
  if (bizError) return { status: 'upstream-error', httpStatus: 200, httpCode: 200, detail: bizError }

  const usage = payload && typeof payload === 'object' ? payload.usage : undefined
  if (!usage || typeof usage !== 'object') return { status: 'bad-payload' }

  const windows = {
    rolling: normalizeOfficialWindow(usage.rolling),
    weekly: normalizeOfficialWindow(usage.weekly),
    monthly: normalizeOfficialWindow(usage.monthly),
  }
  if (windows.rolling === null && windows.weekly === null && windows.monthly === null) {
    return { status: 'bad-payload' }
  }
  return { status: 'ok', windows }
}

// --- 上游：用量导出（今日按人/服务账号拆分） ----------------------------------

function emptyTotals() {
  return {
    costUsd: 0,
    requests: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function finalizeTotals(totals) {
  const tokens = totals.tokens
  tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite
  return totals
}

function addTotals(target, source) {
  target.costUsd += source.costUsd
  target.requests += source.requests
  target.tokens.input += source.tokens.input
  target.tokens.output += source.tokens.output
  target.tokens.cacheRead += source.tokens.cacheRead
  target.tokens.cacheWrite += source.tokens.cacheWrite
  return target
}

/** 官方总量 − 本机估算，逐项夹到 0（日志/导出有延迟时可能暂时为负）。 */
function differenceTotals(official, local) {
  const result = emptyTotals()
  result.costUsd = Math.max(0, official.costUsd - (Number(local.costUsd) || 0))
  result.requests = Math.max(0, official.requests - (Number(local.attempts) || 0))
  const localTokens = local.tokens || {}
  result.tokens.input = Math.max(0, official.tokens.input - (Number(localTokens.input) || 0))
  result.tokens.output = Math.max(0, official.tokens.output - (Number(localTokens.output) || 0))
  result.tokens.cacheRead = Math.max(0, official.tokens.cacheRead - (Number(localTokens.cacheRead) || 0))
  result.tokens.cacheWrite = Math.max(0, official.tokens.cacheWrite - (Number(localTokens.cacheWrite) || 0))
  return finalizeTotals(result)
}

/** 极简 CSV 解析：支持双引号字段、转义双引号、CRLF。 */
function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (quoted) {
      if (ch === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  if (rows.length > 0 && rows[0].length > 0) rows[0][0] = rows[0][0].replace(/^\uFEFF/, '')
  return rows
}

function utcDateString(now) {
  return new Date(now).toISOString().slice(0, 10)
}

/**
 * 解析用量导出 CSV，仅保留当天的 DeepSeek V4.1 Flash 行并聚合成：
 *   all    —— 整个 workspace 当日总计
 *   groups —— 按成员/服务账号分组的当日总计（仅数字，不保留邮箱或姓名）
 *
 * @param text - CSV 文本。
 * @param now - 当前时间（epoch 毫秒）。
 */
function summarizeExportToday(text, now) {
  const rows = parseCsv(text)
  if (rows.length === 0) return { status: 'bad-payload' }
  const header = rows[0]
  const col = Object.fromEntries(header.map((name, index) => [name, index]))
  const needed = [
    'day', 'user_type', 'user_id', 'provider', 'model', 'requests',
    'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_5m_tokens',
    'cache_write_1h_tokens', 'cost_usd',
  ]
  if (needed.some((name) => col[name] === undefined)) return { status: 'bad-payload' }

  const day = utcDateString(now)
  const all = emptyTotals()
  const groups = new Map()
  for (const row of rows.slice(1)) {
    if (row.length <= 1 || row[col.day] !== day) continue
    if (row[col.model] !== TRACKED_MODEL) continue
    if (!String(row[col.provider] || '').startsWith('opencode-go')) continue
    const cost = Number(row[col.cost_usd])
    const requests = Number(row[col.requests]) || 0
    const input = Number(row[col.input_tokens]) || 0
    const output = Number(row[col.output_tokens]) || 0
    const cacheRead = Number(row[col.cache_read_tokens]) || 0
    const cacheWrite = (Number(row[col.cache_write_5m_tokens]) || 0) + (Number(row[col.cache_write_1h_tokens]) || 0)
    if (!Number.isFinite(cost)) continue
    const bucket = emptyTotals()
    bucket.costUsd = cost
    bucket.requests = requests
    bucket.tokens.input = input
    bucket.tokens.output = output
    bucket.tokens.cacheRead = cacheRead
    bucket.tokens.cacheWrite = cacheWrite
    addTotals(all, bucket)
    const key = `${row[col.user_type]}:${row[col.user_id]}`
    if (!groups.has(key)) {
      groups.set(key, {
        userType: row[col.user_type],
        userId: row[col.user_id],
        totals: emptyTotals(),
      })
    }
    addTotals(groups.get(key).totals, bucket)
  }
  finalizeTotals(all)
  for (const group of groups.values()) finalizeTotals(group.totals)
  return { status: 'ok', day, all, groups: [...groups.values()] }
}

/**
 * 读取一个账号所属 workspace 的今日用量导出。没开通 usage:read 时返回粗粒度状态。
 *
 * @param apiKey - 凭据值（绝不外传）。
 * @param now - 当前时间（epoch 毫秒）。
 */
async function fetchUsageExport(apiKey, now) {
  let response
  try {
    response = await fetch(USAGE_EXPORT_URL, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'text/csv, application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (error) {
    return classifyThrow(error)
  }

  if (!response.ok) {
    let code = ''
    try {
      const payload = await response.json()
      if (payload && payload.error && typeof payload.error.code === 'string') code = payload.error.code
    } catch {
      /* 非 JSON 错误不解析 */
    }
    if (response.status === 403 && code === 'missing_scope') return { status: 'missing-scope' }
    if (response.status === 401 || response.status === 403) return { status: 'unauthorized' }
    return { status: 'upstream-error', httpStatus: response.status }
  }

  let text
  try {
    text = await response.text()
  } catch {
    return { status: 'bad-payload' }
  }
  return summarizeExportToday(text, now)
}

/**
 * 识别当前 key 对应的成员/服务账号身份，用来在导出里区分「自己的 key」与
 * workspace 里的其他服务账号。只返回 id 类型，不保留邮箱、姓名或 workspace 名称。
 */
async function readExportIdentity(apiKey) {
  try {
    const response = await fetch(CONSOLE_ME_URL, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const payload = await response.json()
    const credential = payload && payload.credential
    if (!credential || typeof credential !== 'object') return null
    if (credential.kind === 'service_key' && credential.service_account && credential.service_account.id) {
      return { userType: 'service_account', userId: String(credential.service_account.id) }
    }
    if (credential.kind === 'personal_key' && credential.user && credential.user.id) {
      return { userType: 'member', userId: String(credential.user.id) }
    }
    return null
  } catch {
    return null
  }
}

function cloneTotals(source) {
  return {
    costUsd: source.costUsd,
    requests: source.requests,
    tokens: { ...source.tokens },
  }
}

/**
 * 把导出的 workspace 当日总量按身份拆成「当前 key 自己的服务账号/成员」和
 * 「同 workspace 的其他账号」。
 *
 * 为什么今日不再用「自己的导出组 − 本机会话估算」：会话日志是攒批落盘的，
 * 官方导出更新比日志早几十秒到几分钟，差额会被错误地塞进「其他人」。
 * 用户要的是能对得上后台的整数/小数，因此今日直接把当前 key 的导出组作为「我」，
 * 其他组作为「其他人」；会话日志仍用于没有导出的账号和官方窗口估算。
 *
 * @returns `{ me, others }`；没有身份信息时返回 null。
 */
function splitTodayByIdentity(exported, identity) {
  if (!identity) return null
  let me = null
  const others = emptyTotals()
  for (const group of exported.groups) {
    if (group.userType === identity.userType && group.userId === identity.userId) {
      me = group.totals
    } else {
      addTotals(others, group.totals)
    }
  }
  return { me, others: finalizeTotals(others) }
}

/** 统一成客户端展示用的浅副本，避免共享导出对象导致后续累加串账。 */
function asDisplayTotals(totals, source) {
  return {
    ...cloneTotals(totals),
    costUsd: roundUsd(totals.costUsd),
    estimated: true,
    source,
  }
}

/**
 * 拉取一个账号的官方接口：额度窗口 + 今日导出 + 导出身份。
 * 所有请求并发发出；凭据只在宿主内使用。
 */
async function fetchOfficialAccount(ctx, account, now) {
  const apiKey = await resolveSecret(ctx, account.credentialRef)
  if (apiKey === undefined) {
    return { usage: { status: 'no-credential' }, exported: { status: 'no-credential' }, identity: null }
  }
  const [usage, exported] = await Promise.all([
    fetchGoUsage(apiKey),
    fetchUsageExport(apiKey, now),
  ])
  const identity = exported.status === 'ok' ? await readExportIdentity(apiKey) : null
  return { usage, exported, identity }
}

// --- 快照组装 ----------------------------------------------------------------

const WINDOW_TO_LOCAL = { rolling: 'rolling5h', weekly: 'weekly', monthly: 'monthly' }

/** 日志统计失败时的零桶，保证客户端永远能拿到同形状的数据。 */
function emptyLocalBucket() {
  return {
    since: null,
    costUsd: 0,
    attempts: 0,
    peakAttempts: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, total: 0 },
  }
}

function emptyLocalStats() {
  return {
    today: emptyLocalBucket(),
    todayUtc: emptyLocalBucket(),
    rolling5h: emptyLocalBucket(),
    weekly: emptyLocalBucket(),
    monthly: emptyLocalBucket(),
  }
}

function buildToday(exported, identity, local) {
  const today = {
    local: local.today,
    localUtc: local.todayUtc,
    // 展示用「我」：默认为本地会话估算；有后台导出时改用当前 key 的导出组。
    me: local.today,
    meSource: 'session',
    official: null,
    others: null,
    officialDate: exported.status === 'ok' ? exported.day : null,
    reason: exported.status === 'ok' ? null : exported.status,
  }
  if (exported.status !== 'ok') return today

  today.official = { ...asDisplayTotals(exported.all, 'export'), since: local.today.since }
  const split = splitTodayByIdentity(exported, identity)
  if (split) {
    if (split.me) {
      today.me = {
        ...asDisplayTotals(split.me, 'export'),
        since: local.today.since,
        attempts: split.me.requests,
      }
      today.meSource = 'export'
      today.others = asDisplayTotals(split.others, 'export')
    } else {
      // 当前 key 今日在导出里还没有行：其余账号仍可精确归到「其他人」，
      // 「我」先保留会话日志估算，等下一次刷新导出就会补齐。
      today.others = asDisplayTotals(split.others, 'export')
    }
  } else {
    // 极少数拿不到 key 身份的旧接口情况：退回「整个 workspace − 本机（UTC 日）」。
    today.others = asDisplayTotals(differenceTotals(exported.all, local.todayUtc), 'estimate')
  }
  return today
}

function buildWindows(usage, local, monthlyAllowanceUsd) {
  if (!usage || usage.status !== 'ok' || !usage.windows) return null
  const windows = {}
  for (const [windowName, localKey] of Object.entries(WINDOW_TO_LOCAL)) {
    const raw = usage.windows[windowName]
    if (!raw) {
      windows[windowName] = null
      continue
    }
    const bucket = local[localKey]
    const allowanceUsd = roundUsd(monthlyAllowanceUsd * V41_WINDOW_FRACTIONS[windowName])
    const officialTotalUsd = roundUsd((allowanceUsd * raw.percent) / 100)
    windows[windowName] = {
      percent: raw.percent,
      resetsAt: raw.resetsAt,
      status: raw.status,
      // 旧客户端兼容字段
      measuredUsd: bucket.costUsd,
      budgetUsd: allowanceUsd,
      measuredPercent:
        allowanceUsd > 0 ? Number(((bucket.costUsd / allowanceUsd) * 100).toFixed(1)) : null,
      since: bucket.since,
      // 新统计：本机 / 官方总量估算 / 其他人估算
      local: bucket,
      allowanceUsd,
      officialTotalUsd,
      othersUsd: roundUsd(Math.max(0, officialTotalUsd - bucket.costUsd)),
      localExceedsOfficial: bucket.costUsd > officialTotalUsd + 0.000001,
    }
  }
  return windows
}

function buildAccount(account, fetched, localStats, monthlyAllowanceUsd) {
  const usage = fetched.usage
  const result = {
    id: account.id,
    label: account.label,
    provider: account.provider || null,
    credentialRef: account.credentialRef,
    plan: account.plan || 'go',
    status: usage.status,
    windows: buildWindows(usage, localStats, monthlyAllowanceUsd),
    today: buildToday(fetched.exported, fetched.identity, localStats),
    pricing: {
      model: TRACKED_MODEL,
      plan: account.plan || 'go',
      monthlyAllowanceUsd,
    },
  }
  if (usage.credentialRef) result.credentialRef = usage.credentialRef
  if (usage.httpStatus !== undefined) result.httpStatus = usage.httpStatus
  if (typeof usage.detail === 'string' && usage.detail) result.detail = usage.detail
  return result
}

/**
 * 组装一次完整快照：
 *   1. 各账号并发请求额度 + 今日导出；
 *   2. 读模型目录里的当前月额度；
 *   3. 一次扫描会话日志，按 provider 归因并按各账号官方 resetsAt 对齐窗口；
 *   4. 合并出本机 / 官方总量估算 / 其他人估算。
 */
async function buildSnapshot(ctx, route, quota) {
  const now = Date.now()
  const usageByPlanPromise = readMonthlyUsageByPlan(ctx)
  let fetched
  try {
    fetched = await Promise.all(quota.accounts.map((account) => fetchOfficialAccount(ctx, account, now)))
  } catch (error) {
    // fetchOfficialAccount 内部已吞掉网络错误；这里防御凭据服务的意外异常。
    fetched = quota.accounts.map(() => ({
      usage: { status: 'unreachable' },
      exported: { status: 'unreachable' },
      identity: null,
    }))
    logLine(ctx, `[dsh-quota] 读取账号数据失败: ${error && error.message ? error.message : String(error)}`)
  }
  const usageByPlan = await usageByPlanPromise

  const resolved = quota.accounts.map((account) => ({
    account,
    monthlyAllowanceUsd: resolveMonthlyAllowance(account, usageByPlan),
  }))
  const officialWindowsByAccount = {}
  for (let index = 0; index < resolved.length; index += 1) {
    const usage = fetched[index].usage
    if (usage.status === 'ok' && usage.windows) {
      officialWindowsByAccount[resolved[index].account.id] = usage.windows
    }
  }

  let local
  try {
    local = summarizeSpend({
      now,
      accounts: resolved.map(({ account }) => ({ id: account.id, providers: account.providers })),
      officialWindowsByAccount,
    })
  } catch (error) {
    logLine(ctx, `[dsh-quota] 本机日志统计失败: ${error && error.message ? error.message : String(error)}`)
    local = { today: emptyLocalBucket(), byAccount: {}, latestEventAt: 0, scannedFiles: 0 }
  }

  const accounts = resolved.map(({ account, monthlyAllowanceUsd }, index) => {
    const localStats = local.byAccount[account.id] || emptyLocalStats()
    return buildAccount(account, fetched[index], localStats, monthlyAllowanceUsd)
  })

  const defaultAccount = accounts.find((account) => account.id === quota.defaultAccountId) || accounts[0]
  return {
    ok: true,
    fetchedAt: new Date().toISOString(),
    ttlMs: CACHE_TTL_MS,
    route: route && typeof route === 'object' ? { provider: route.provider ?? null, model: route.model ?? null } : null,
    accounts,
    defaultAccountId: defaultAccount.id,
    // 旧客户端兼容：没有 accounts 概念时默认展示的仍是默认账号。
    opencodego: defaultAccount,
    // 旧客户端兼容：顶层「本机今日花费」保留为所有已配置账号的合计。
    spend: {
      today: local.today,
      latestEventAt: local.latestEventAt,
      scannedFiles: local.scannedFiles,
    },
  }
}

// --- 快照缓存 ----------------------------------------------------------------

let cache = null // { at: number, body: object }
let inflight = null

/**
 * 取快照：额度按 60 秒 TTL；`force=true` 时跳过缓存（并重扫会话日志）。
 *
 * @param ctx - cordis 上下文。
 * @param options - `{ force, route, quota }`。
 * @returns 快照响应体。
 */
async function getSnapshot(ctx, options) {
  const force = options !== undefined && options.force === true
  const route = options === undefined ? null : options.route
  const quota = options && options.quota ? options.quota : resolveQuotaConfig(null)

  if (!force && cache !== null && Date.now() - cache.at < CACHE_TTL_MS) {
    if (route && typeof route.provider === 'string') {
      cache.body.route = { provider: route.provider ?? null, model: route.model ?? null }
    }
    return cache.body
  }
  if (inflight !== null) return inflight

  inflight = buildSnapshot(ctx, route, quota)
    .then((body) => {
      cache = { at: Date.now(), body }
      return body
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/**
 * 从查询串里取出 route 信息（客户端带上当前 provider/model，仅用于回显）。
 *
 * @param url - 请求 URL。
 * @returns `{ provider, model }`。
 */
function readRoute(url) {
  try {
    const parsed = new URL(url, 'http://127.0.0.1')
    return {
      provider: parsed.searchParams.get('provider') || null,
      model: parsed.searchParams.get('model') || null,
    }
  } catch {
    return { provider: null, model: null }
  }
}

// --- 插件入口 ----------------------------------------------------------------

export function apply(ctx, config) {
  const quota = resolveQuotaConfig(config)
  const handleUsageSummary = createUsageSummaryHandler(ctx.get('profileContext')?.home)

  // 配置重载后旧缓存里的账号列表可能已经过期，直接清掉，下一次请求重建。
  cache = null
  inflight = null
  modelCatalogCache = null

  /**
   * 浏览器信任栅栏。connection 不可用时 fail-open 并 warn 一次，避免把面板打死。
   */
  function rejected(req, res) {
    try {
      const connection = ctx.get('connection') || Reflect.get(ctx, 'connection')
      if (!connection || typeof connection.requestRejection !== 'function') {
        if (!rejected.warned) {
          rejected.warned = true
          logLine(ctx, '[dsh-quota] 信任栅栏不可用：connection 服务缺失，自定义路由将放行处理')
        }
        return false
      }
      const code = connection.requestRejection(req)
      if (code === undefined || code === null || code === false) return false
      res.statusCode = typeof code === 'number' ? code : 403
      res.end()
      return true
    } catch {
      return false
    }
  }

  async function handleState(req, res) {
    try {
      sendJson(res, 200, await getSnapshot(ctx, { force: false, route: readRoute(req.url), quota }))
    } catch (error) {
      logLine(ctx, `[dsh-quota] state 失败: ${error && error.message ? error.message : String(error)}`)
      sendJson(res, 500, { ok: false, error: 'quota-state-failed' })
    }
  }

  async function handleRefresh(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    try {
      sendJson(res, 200, await getSnapshot(ctx, { force: true, route: readRoute(req.url), quota }))
    } catch (error) {
      logLine(ctx, `[dsh-quota] refresh 失败: ${error && error.message ? error.message : String(error)}`)
      sendJson(res, 500, { ok: false, error: 'quota-refresh-failed' })
    }
  }

  function registerRoutes(host) {
    const disposers = []
    for (const route of [
      { kind: 'exact', path: `${ROUTE_PREFIX}/state`, handler: handleState },
      { kind: 'exact', path: `${ROUTE_PREFIX}/refresh`, handler: handleRefresh },
      { kind: 'exact', path: USAGE_SUMMARY_PATH, handler: handleUsageSummary },
    ]) {
      const inner = route.handler
      const guarded = {
        ...route,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          return inner(req, res)
        },
      }
      const dispose = host.register(guarded)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    return () => {
      for (const dispose of disposers) dispose()
    }
  }

  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    ctx.effect(() => registerRoutes(webServer))
  } else {
    ctx.inject(['webServer'], (sub) => {
      sub.effect(() => registerRoutes(sub.webServer))
    })
  }

  logLine(ctx, `[dsh-quota] 已挂载 /__dsh-quota（分渠道额度 + 本机/其他人用量，${quota.accounts.length} 个账号）`)
}
