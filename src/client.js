// dsh-quota — 客户端（浏览器端）。
//
// 打包格式（client-modules 协议）：经典脚本，通过 window.__ModuleLoader__.load({id, factory})
// 注册工厂；factory 拿到 require 并返回插件导出。id 必须等于包名。
// 只用 React.createElement，不引入任何外部资源，也不访问任何外部域名：
// 所有请求都是本机同源相对路径 /__dsh-quota/*。
//
// 界面位置：composer 底部工具行右侧（`conversation.input.right`，list slot）——
// 也就是输入框下方、模型选择器/上下文表左侧的那一撮，属于官方支持的插槽。
// 额度数据全部由宿主半侧抓取，浏览器永远看不到 API key。
//
// 百分比一律展示上游官方整数（如 10%）。金额分成三本账：
//   今日有后台导出：我 = 当前 key 的账号导出值，其他人 = 同 workspace 其他账号导出值，
//                  直接对得上后台，不把日志攒批的时间差塞进其他人；
//   官方窗口（5 小时 / 本周 / 本月）：我 = 本机会话日志估算，
//                  其他人 = 账号官方总量 − 我（按官方整数百分比估算）；
//   官方合计 = 官方百分比 × 当前月额度 / 窗口占比。
// 面板跟随顶部账号标签，只展开当前选中账号的额度与用量。

window.__ModuleLoader__.load({
  id: 'dsh-quota',
  deps: ['./client.usage.js'],
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const usageStats = require('./client.usage.js')

    const NS = 'quota'
    const ROUTE = '/__dsh-quota'
    const POLL_MS = 60 * 1000
    const ACCOUNT_STORAGE_KEY = 'dsh-quota:account'

    function readStoredAccount() {
      try {
        const value = window.localStorage.getItem(ACCOUNT_STORAGE_KEY)
        return value && value.length > 0 ? value : null
      } catch {
        return null
      }
    }

    function writeStoredAccount(id) {
      try {
        window.localStorage.setItem(ACCOUNT_STORAGE_KEY, id)
      } catch {
        /* localStorage 不可用时只在本次渲染里记住 */
      }
    }

    // --- 文案（中英双语；locale 服务不可用时按浏览器语言兜底）-----------------------

    const dict = {
      zh: {
        label: '额度',
        title: '订阅额度',
        window5h: '5 小时',
        weekly: '本周',
        monthly: '本月',
        loading: '读取中…',
        refresh: '刷新',
        refreshing: '刷新中…',
        resetsIn: '{n} 后重置',
        resetsSoon: '即将重置',
        noCredential: '未配置 {ref}',
        unauthorized: '鉴权失败（key 失效或未订阅）',
        unreachable: '网络不可达',
        timeout: '请求超时',
        upstreamError: '上游返回 {code}',
        badPayload: '上游返回结构不符',
        goTitle: 'OpenCode Go（DeepSeek V4.1 Flash）',
        goHint: '百分比取自上游官方数据，与官方控制台一致。',
        openHint: '点击查看明细',
        switchAccount: '切换账号',
        defaultAccount: '默认',
        accountFallback: '我的',
        localTitle: '本机今日花费',
        localTitleMulti: '本机今日花费（账号合计）',
        localHint: '按 OpenCode Go 的单价表估算，只统计本机 DSH 的流量。其它电脑上的 DSH 用量不在其中。',
        localHintMulti:
          '按 OpenCode Go 的单价表估算，只统计本机 DSH 的流量（已配置账号合计）。其它电脑上的 DSH 用量不在其中。',
        localToday: '今天',
        localOffline: '本机统计不可用',
        localStale: '本机统计滞后约 {n} 分钟（会话日志攒批落盘）',
        channelTitle: '本账号用量拆分',
        channelHint:
          '切换上方账号标签会同时切换额度与用量。今日导出按 UTC 日：「我」取当前 key 的账号导出值，「其他人」取同 workspace 其他账号；没有 Usage 读取权限时今日其他人显示 —。5 小时/本周/本月为官方窗口估算：我来自本机会话日志，其他人 = 官方总量 − 我。',
        localMe: '我',
        others: '其他人',
        officialShort: '官方约',
        amount: '金额',
        tokens: 'Tokens',
        officialToday: '后台今日合计',
        todayUtcHint: '今日后台数据按 UTC 日',
        exportMissingScope: '该账号的 key 未开通 Usage 读取权限，今日其他人无法估算',
        exportUnauthorized: '后台导出鉴权失败，今日其他人无法估算',
        exportUnavailable: '后台导出暂不可用，今日其他人无法估算',
        exportNoCredential: '未配置该账号凭据，无法读取后台数据',
        tokenBreakdown: '输入 {input} · 输出 {output} · 缓存读 {cache}',
        windowEstimateHint: '本机为会话日志估算；官方与其他人为按官方额度百分比估算',
      },
      en: {
        label: 'Quota',
        title: 'Subscription quota',
        window5h: '5-hour',
        weekly: 'Weekly',
        monthly: 'Monthly',
        loading: 'Loading…',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        resetsIn: 'resets in {n}',
        resetsSoon: 'resetting soon',
        noCredential: 'No {ref} configured',
        unauthorized: 'Unauthorized (expired key or no subscription)',
        unreachable: 'Network unreachable',
        timeout: 'Request timed out',
        upstreamError: 'Upstream returned {code}',
        badPayload: 'Unexpected upstream payload',
        goTitle: 'OpenCode Go (DeepSeek V4.1 Flash)',
        goHint: 'Percentages come from the upstream API and match the official console.',
        openHint: 'Click for details',
        switchAccount: 'Switch account',
        defaultAccount: 'Default',
        accountFallback: 'Mine',
        localTitle: 'Today on this machine',
        localTitleMulti: 'Today on this machine (all accounts)',
        localHint: 'Estimated with the OpenCode Go rate card. Counts DSH traffic on this machine only; usage from your other computers is not included.',
        localHintMulti:
          'Estimated with the OpenCode Go rate card. Counts DSH traffic on this machine across all configured accounts; usage from your other computers is not included.',
        localToday: 'Today',
        localOffline: 'Local stats unavailable',
        localStale: 'Local stats lag by ~{n} min (session logs flush in batches)',
        channelTitle: 'Usage breakdown for this account',
        channelHint:
          'The account tabs above switch both quota and usage. Today’s export uses UTC: “Me” is the current key’s exported account and “Others” are other accounts in the workspace; without Usage read permission today’s Others shows —. For 5-hour / weekly / monthly, Me comes from local session logs and Others = official total − Me.',
        localMe: 'Me',
        others: 'Others',
        officialShort: 'Official',
        amount: 'Amount',
        tokens: 'Tokens',
        officialToday: 'Official total today',
        todayUtcHint: 'Daily backend data uses the UTC day',
        exportMissingScope: 'This key lacks Usage read permission, so today’s usage by others cannot be estimated',
        exportUnauthorized: 'Usage export authorization failed; today’s usage by others cannot be estimated',
        exportUnavailable: 'Usage export is temporarily unavailable; today’s usage by others cannot be estimated',
        exportNoCredential: 'No credential configured for this account; backend data is unavailable',
        tokenBreakdown: 'Input {input} · Output {output} · Cache read {cache}',
        windowEstimateHint: 'Local is estimated from session logs; official and others are estimated from official quota percentages',
      },
    }

    function langFallback() {
      try {
        const tags = (navigator.languages || []).concat([navigator.language])
        for (const tag of tags) {
          const primary = String(tag || '').toLowerCase().split('-')[0]
          if (primary === 'zh') return 'zh'
          if (primary === 'en') return 'en'
        }
      } catch {
        /* navigator 不可用 */
      }
      return 'zh'
    }

    let localeService = null

    function t(key, params) {
      let text
      if (localeService && typeof localeService.translate === 'function') {
        const fromService = localeService.translate(NS, key)
        if (typeof fromService === 'string' && fromService !== key) text = fromService
      }
      if (text === undefined) {
        const table = dict[langFallback()] || dict.zh
        text = table[key] !== undefined ? table[key] : dict.zh[key] !== undefined ? dict.zh[key] : key
      }
      if (params) {
        for (const name of Object.keys(params)) {
          text = text.split(`{${name}}`).join(String(params[name]))
        }
      }
      return text
    }

    // 百分比以官方整数为准；本机金额用于和官方总量做差额估算，不拿它伪造
    // 「更精确的百分比」。v0.5.0 起宿主按账号返回 today / windows 三本账。

    async function fetchState(force) {
      const response = await fetch(force ? `${ROUTE}/refresh` : `${ROUTE}/state`, {
        method: force ? 'POST' : 'GET',
        headers: { accept: 'application/json' },
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    function statusText(section) {
      switch (section.status) {
        case 'no-credential':
          return t('noCredential', { ref: section.credentialRef || '' })
        case 'unauthorized':
          return t('unauthorized')
        case 'unreachable':
          return t('unreachable')
        case 'timeout':
          return t('timeout')
        case 'upstream-error':
          // 业务层错误（HTTP 200 但 body 报错）带 detail，直接展示厂商原话，
          // 否则使用者只会看到「上游返回 200」而完全不知道发生了什么。
          if (section.detail) return section.detail
          return t('upstreamError', { code: section.httpStatus === undefined ? '?' : section.httpStatus })
        case 'bad-payload':
          return t('badPayload')
        default:
          return section.status
      }
    }

    /** 官方整数百分比：进度条、余额文案都以它为准。 */
    function fmtWindowPercent(window) {
      const raw = Number(window.percent)
      return `${Number.isFinite(raw) ? Math.round(raw) : 0}%`
    }

    /** 剩余时间的人类可读形式（分钟 / 小时 / 天三档）。 */
    function fmtRemain(iso) {
      if (typeof iso !== 'string') return null
      const until = Date.parse(iso)
      if (!Number.isFinite(until)) return null
      const left = until - Date.now()
      if (left <= 0) return t('resetsSoon')
      const minutes = Math.floor(left / 60000)
      if (minutes < 60) return t('resetsIn', { n: `${minutes}m` })
      const hours = Math.floor(minutes / 60)
      if (hours < 48) return t('resetsIn', { n: `${hours}h` })
      return t('resetsIn', { n: `${Math.floor(hours / 24)}d` })
    }

    function fmtClock(iso) {
      if (typeof iso !== 'string') return '—'
      const at = Date.parse(iso)
      if (!Number.isFinite(at)) return '—'
      const d = new Date(at)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /**
     * 美元金额格式化（本机分组专用）。
     *
     * 为什么要分档：本机单窗口金额跨度很大 —— 5 小时窗口常见 $0.4，
     * 月度可能到十几刀。固定两位小数会让 $0.0012 显示成 $0.00（看着像没花钱），
     * 固定四位小数又让 $12.5871 显得过于精确。所以按量级选精度。
     *
     * @param value - 美元金额。
     * @returns 形如 `$0.43` / `$0.0012` / `$12.59`。
     */
    function fmtUsd(value) {
      // 显式挡掉 null/''/布尔：Number(null) === 0，不挡会让「没有数据」显示成 $0
      // （看着像「这窗口一分钱没花」，与真实语义「没算出来」完全不同）。
      if (typeof value !== 'number' && typeof value !== 'string') return '—'
      if (value === '') return '—'
      const amount = Number(value)
      if (!Number.isFinite(amount) || amount < 0) return '—'
      if (amount === 0) return '$0'
      if (amount < 0.01) return `$${amount.toFixed(4)}`
      return `$${amount.toFixed(2)}`
    }

    /** token 数的紧凑显示：1234 → 1.2K，6.7M，173.6M。 */
    function fmtTokens(value) {
      if (typeof value !== 'number' && typeof value !== 'string') return '—'
      if (value === '') return '—'
      const count = Number(value)
      if (!Number.isFinite(count) || count < 0) return '—'
      if (count < 1000) return String(Math.round(count))
      if (count < 1e6) return `${(count / 1e3).toFixed(1)}K`
      if (count < 1e9) return `${(count / 1e6).toFixed(2)}M`
      return `${(count / 1e9).toFixed(2)}B`
    }

    function tokenTitle(bucket) {
      const tokens = bucket && bucket.tokens ? bucket.tokens : null
      if (!tokens) return undefined
      return t('tokenBreakdown', {
        input: fmtTokens(tokens.input),
        output: fmtTokens(tokens.output),
        cache: fmtTokens(tokens.cacheRead),
      })
    }

    function exportReasonText(reason) {
      if (reason === 'missing-scope') return t('exportMissingScope')
      if (reason === 'unauthorized') return t('exportUnauthorized')
      if (reason === 'no-credential') return t('exportNoCredential')
      return t('exportUnavailable')
    }

    // --- 样式（只用主题变量，跟随明暗）--------------------------------------------

    const styles = {
      root: { position: 'relative', display: 'flex', alignItems: 'center', flex: 'none' },
      trigger: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        height: 24,
        padding: '0 8px',
        borderRadius: 999,
        fontSize: 12,
        lineHeight: 1,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'var(--dsw-alias-text-primary, inherit)',
      },
      busy: { opacity: 0.6, cursor: 'default' },
      dot: { width: 6, height: 6, borderRadius: 3, flex: 'none' },
      sep: { opacity: 0.3, margin: '0 1px' },
      muted: { opacity: 0.62 },
      strong: { fontWeight: 600 },
      panel: {
        position: 'absolute',
        right: 0,
        bottom: 'calc(100% + 8px)',
        zIndex: 40,
        width: 360,
        maxHeight: 'min(76vh, 680px)',
        overflowY: 'auto',
        padding: '10px 12px 12px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
        background: 'var(--dsw-specific-tip, #2b2b2b)',
        color: 'var(--dsw-alias-text-primary, inherit)',
        boxShadow: '0 8px 28px rgba(0,0,0,.28)',
        fontSize: 12,
        lineHeight: 1.5,
        textAlign: 'left',
      },
      panelHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 },
      panelTitle: { fontWeight: 600, fontSize: 12.5 },
      accountBar: { display: 'flex', flexWrap: 'wrap', gap: 4, marginBottom: 8 },
      accountTab: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        padding: '2px 8px',
        fontSize: 11,
        lineHeight: 1.5,
        borderRadius: 999,
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
        opacity: 0.7,
      },
      accountTabActive: {
        opacity: 1,
        fontWeight: 600,
        borderColor: 'var(--dsw-alias-state-business-primary, #4a7cff)',
        color: 'var(--dsw-alias-state-business-primary, #4a7cff)',
      },
      accountTag: { fontWeight: 600, opacity: 0.9 },
      defaultMark: { opacity: 0.55, fontWeight: 400, fontSize: 10 },
      group: { marginTop: 10 },
      groupTitle: { fontWeight: 600, marginBottom: 6, opacity: 0.9 },
      hint: { opacity: 0.55, fontSize: 11, marginTop: 4 },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      rowLabel: { width: 52, flex: 'none', opacity: 0.75 },
      rowValue: { width: 52, flex: 'none', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
      track: {
        position: 'relative',
        flex: 1,
        height: 6,
        borderRadius: 3,
        overflow: 'hidden',
        background: 'var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
      },
      fill: { position: 'absolute', left: 0, top: 0, bottom: 0, borderRadius: 3 },
      reset: { marginTop: 2, fontSize: 11, opacity: 0.55, textAlign: 'right' },
      foot: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 12 },
      btn: {
        padding: '3px 10px',
        fontSize: 12,
        borderRadius: 6,
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))',
        background: 'transparent',
        color: 'inherit',
      },
      err: { color: 'var(--dsw-alias-state-error-primary, #e5484d)' },
      // 本机分组的「金额行」：标签左、金额右，中间用点线撑开，扫一眼就能对账。
      amountRow: {
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
        padding: '2px 0',
      },
      amountLabel: { flex: 'none', opacity: 0.75 },
      amountDots: {
        flex: 1,
        borderBottom: '1px dotted var(--dsw-alias-border-l1, rgba(128,128,128,.3))',
        transform: 'translateY(-3px)',
      },
      amount: {
        flex: 'none',
        fontVariantNumeric: 'tabular-nums',
        fontWeight: 600,
      },
      section: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))' },
      channelCard: {
        marginTop: 6,
        padding: '7px 8px 8px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22))',
        background: 'rgba(128,128,128,.05)',
      },
      channelHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, marginBottom: 4 },
      channelName: { fontWeight: 600, fontSize: 12 },
      usageGrid: {
        display: 'grid',
        gridTemplateColumns: 'minmax(76px, 1fr) auto auto',
        columnGap: 10,
        rowGap: 2,
        alignItems: 'baseline',
        fontSize: 11.5,
      },
      colHead: { fontSize: 10, opacity: 0.5, textAlign: 'right' },
      num: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      numStrong: { textAlign: 'right', fontVariantNumeric: 'tabular-nums', fontWeight: 600, whiteSpace: 'nowrap' },
      windowGrid: {
        display: 'grid',
        gridTemplateColumns: 'minmax(64px, 1.15fr) repeat(3, minmax(52px, 1fr))',
        columnGap: 6,
        rowGap: 2,
        alignItems: 'baseline',
        marginTop: 6,
        paddingTop: 5,
        borderTop: '1px dotted var(--dsw-alias-border-l1, rgba(128,128,128,.25))',
        fontSize: 10.5,
      },
      windowLabel: { opacity: 0.72, whiteSpace: 'nowrap' },
      officialTotal: { opacity: 0.58, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      todayOfficial: { marginTop: 3, fontSize: 10, opacity: 0.5, fontVariantNumeric: 'tabular-nums' },
      note: { marginTop: 3, fontSize: 10.5, opacity: 0.58 },
    }

    /** 按用量着色：低用量中性，越高越警示。 */
    function fillColor(percent) {
      if (percent >= 90) return 'var(--dsw-alias-state-error-primary, #e5484d)'
      if (percent >= 70) return 'var(--dsw-alias-state-warning-primary, #e6a23c)'
      return 'var(--dsw-alias-state-business-primary, #4a7cff)'
    }

    /** 进度条与着色用的数值：一律用官方整数百分比。 */
    function effectivePercent(window) {
      const raw = Number(window.percent)
      return Number.isFinite(raw) ? raw : 0
    }

    /** 单个额度窗口行：进度条 + 官方百分比 + 重置倒计时。 */
    function WindowRow({ label, window }) {
      if (!window) {
        return React.createElement(
          'div',
          { style: { ...styles.row, marginBottom: 8 } },
          React.createElement('span', { style: styles.rowLabel }, label),
          React.createElement('span', { style: { ...styles.muted, flex: 1 } }, '—'),
        )
      }
      const percent = effectivePercent(window)
      return React.createElement(
        'div',
        { style: { marginBottom: 8 } },
        React.createElement(
          'div',
          { style: styles.row },
          React.createElement('span', { style: styles.rowLabel }, label),
          React.createElement(
            'div',
            { style: styles.track },
            React.createElement('div', {
              style: { ...styles.fill, width: `${Math.min(100, percent)}%`, background: fillColor(percent) },
            }),
          ),
          React.createElement('span', { style: styles.rowValue }, fmtWindowPercent(window)),
        ),
        React.createElement(
          'div',
          { style: styles.reset },
          fmtRemain(window.resetsAt) || '',
        ),
      )
    }

    /**
     * 一行「标签 ─── 金额」的对账行。
     *
     * @param props - `{ label, value }`。
     */
    function AmountRow({ label, value }) {
      return React.createElement(
        'div',
        { style: styles.amountRow },
        React.createElement('span', { style: styles.amountLabel }, label),
        React.createElement('span', { style: styles.amountDots }),
        React.createElement('span', { style: styles.amount }, value),
      )
    }

    /** 旧宿主（没有分账号 today 字段）时的回退：只显示本机今日合计。 */
    function LocalSpendGroup({ spend, multi }) {
      // 三种异常都要各自成句，否则使用者看到空白会以为插件坏了：
      //   spend 为 null       → 宿主没算（统计失败或还没跑完）
      //   latestEventAt 为 0  → 跑了，但一条 Go 用量都没扫到
      //   滞后 > 10 分钟      → 数据是旧的（DSH 攒批落盘），必须明说
      let body
      if (!spend || typeof spend !== 'object') {
        body = React.createElement('div', { style: styles.muted }, t('localOffline'))
      } else {
        const lagMinutes = (() => {
          const at = Number(spend.latestEventAt)
          if (!Number.isFinite(at) || at <= 0) return null
          return Math.max(0, Math.round((Date.now() - at) / 60000))
        })()
        const bucket = spend.today
        body = React.createElement(
          'div',
          null,
          React.createElement(AmountRow, {
            label: t('localToday'),
            value: bucket && typeof bucket === 'object' ? fmtUsd(bucket.costUsd) : '—',
          }),
          // 滞后提示只在真的滞后时才出现，正常情况不占版面。
          lagMinutes !== null && lagMinutes > 10
            ? React.createElement(
                'div',
                { style: { ...styles.muted, fontSize: 11, marginTop: 4 } },
                t('localStale', { n: lagMinutes }),
              )
            : null,
        )
      }

      return React.createElement(
        'div',
        { style: styles.group },
        React.createElement('div', { style: styles.groupTitle }, t(multi ? 'localTitleMulti' : 'localTitle')),
        body,
        React.createElement('div', { style: styles.hint }, t(multi ? 'localHintMulti' : 'localHint')),
      )
    }

    const WINDOW_ROWS = [
      ['rolling', 'window5h'],
      ['weekly', 'weekly'],
      ['monthly', 'monthly'],
    ]

    /**
     * 当前选中账号的用量卡：
     *   今天：我（优先取后台导出当前 key 的组）/ 其他人（同 workspace 其他账号导出组）/
     *         后台今日合计；
     *   5 小时、本周、本月：我（本机会话日志）/ 其他人 / 官方合计（按官方整数百分比估算）。
     *
     * 今日有导出时直接用官方导出组，避免把「本机日志攒批落盘」与「后台导出」的
     * 时间差误算到其他人头上。没有导出权限时「今日其他人」明确显示 — 并说明原因，
     * 绝不把缺失数据伪装成 $0。
     */
    function ChannelUsageCard({ account, active }) {
      const today = account && account.today && typeof account.today === 'object' ? account.today : null
      const localToday = today && today.local && typeof today.local === 'object' ? today.local : null
      // v0.5.1 起 today.me 是展示用「我」（有导出时来自官方导出组）；旧快照退回 local。
      const myToday =
        today && today.me && typeof today.me === 'object'
          ? today.me
          : localToday
      const others = today && today.others && typeof today.others === 'object' ? today.others : null
      const officialToday =
        today && today.official && typeof today.official === 'object' ? today.official : null
      const windows =
        account && account.windows && typeof account.windows === 'object' ? account.windows : null
      const localAmount = myToday ? fmtUsd(myToday.costUsd) : '—'
      const localTokens = myToday ? fmtTokens(myToday.tokens && myToday.tokens.total) : '—'
      const othersAmount = others ? `≈${fmtUsd(others.costUsd)}` : '—'
      const othersTokens = others ? `≈${fmtTokens(others.tokens && others.tokens.total)}` : '—'

      const todayCells = [
        React.createElement('span', { key: 'h0' }),
        React.createElement('span', { key: 'h1', style: styles.colHead }, t('amount')),
        React.createElement('span', { key: 'h2', style: styles.colHead }, t('tokens')),
        React.createElement('span', { key: 'l0' }, `${t('localMe')} · ${t('localToday')}`),
        React.createElement(
          'span',
          { key: 'l1', style: styles.num, title: tokenTitle(myToday) },
          localAmount,
        ),
        React.createElement('span', { key: 'l2', style: styles.num }, `${localTokens} tok`),
        React.createElement('span', { key: 'o0' }, `${t('others')} · ${t('localToday')}`),
        React.createElement('span', { key: 'o1', style: styles.num }, othersAmount),
        React.createElement('span', { key: 'o2', style: styles.num }, others ? `${othersTokens} tok` : '—'),
      ]

      let windowGrid = null
      if (windows) {
        const cells = [
          React.createElement('span', { key: 'h0' }),
          React.createElement('span', { key: 'h1', style: styles.colHead }, t('localMe')),
          React.createElement('span', { key: 'h2', style: styles.colHead }, t('others')),
          React.createElement('span', { key: 'h3', style: styles.colHead }, t('officialShort')),
        ]
        for (const [key, labelKey] of WINDOW_ROWS) {
          const row = windows[key]
          if (!row) {
            cells.push(
              React.createElement('span', { key: `${key}-label`, style: styles.windowLabel }, t(labelKey)),
              React.createElement('span', { key: `${key}-local`, style: styles.num }, '—'),
              React.createElement('span', { key: `${key}-others`, style: styles.num }, '—'),
              React.createElement('span', { key: `${key}-official`, style: styles.officialTotal }, '—'),
            )
            continue
          }
          const percent = Number(row.percent)
          const label = `${t(labelKey)}${Number.isFinite(percent) ? ` ${Math.round(percent)}%` : ''}`
          const localBucket = row.local && typeof row.local === 'object' ? row.local : null
          const localUsd =
            localBucket && typeof localBucket.costUsd === 'number'
              ? localBucket.costUsd
              : typeof row.measuredUsd === 'number'
                ? row.measuredUsd
                : null
          const othersUsd = typeof row.othersUsd === 'number' ? row.othersUsd : null
          const officialUsd = typeof row.officialTotalUsd === 'number' ? row.officialTotalUsd : null
          cells.push(
            React.createElement('span', { key: `${key}-label`, style: styles.windowLabel }, label),
            React.createElement(
              'span',
              { key: `${key}-local`, style: styles.num, title: tokenTitle(localBucket) },
              fmtUsd(localUsd),
            ),
            React.createElement('span', { key: `${key}-others`, style: styles.num }, othersUsd === null ? '—' : `≈${fmtUsd(othersUsd)}`),
            React.createElement(
              'span',
              { key: `${key}-official`, style: styles.officialTotal },
              officialUsd === null ? '—' : `≈${fmtUsd(officialUsd)}`,
            ),
          )
        }
        windowGrid = React.createElement('div', { style: styles.windowGrid }, cells)
      }

      let note = null
      if (account && account.status && account.status !== 'ok') {
        note = statusText(account)
      } else if (today && today.reason) {
        note = exportReasonText(today.reason)
      }

      return React.createElement(
        'div',
        {
          style: {
            ...styles.channelCard,
            ...(active
              ? { borderColor: 'var(--dsw-alias-state-business-primary, #4a7cff)' }
              : {}),
          },
        },
        React.createElement(
          'div',
          { style: styles.channelHead },
          React.createElement('span', { style: styles.channelName }, account.label || account.id),
        ),
        React.createElement('div', { style: styles.usageGrid }, todayCells),
        officialToday
          ? React.createElement(
              'div',
              { style: styles.todayOfficial },
              `${t('officialToday')}：≈${fmtUsd(officialToday.costUsd)} · ${fmtTokens(officialToday.tokens && officialToday.tokens.total)} tok（${t('todayUtcHint')}）`,
            )
          : null,
        note ? React.createElement('div', { style: styles.note }, note) : null,
        windowGrid,
      )
    }

    /**
     * 当前选中账号的用量分组：跟随顶部账号标签切换，只展示一个账号，不再同时展开所有渠道。
     * 旧宿主没有 today.local 字段时回退到旧的「本机今日花费」组件。
     */
    function ChannelUsageSection({ account, spend, multi }) {
      const hasChannelUsage = Boolean(
        account && account.today && typeof account.today === 'object' && account.today.local,
      )
      if (!hasChannelUsage) {
        return React.createElement(LocalSpendGroup, {
          spend,
          multi,
        })
      }
      return React.createElement(
        'div',
        { style: styles.section },
        React.createElement(
          'div',
          { style: styles.groupTitle },
          `${account.label || account.id} · ${t('channelTitle')}`,
        ),
        React.createElement(ChannelUsageCard, { account, active: true }),
        React.createElement('div', { style: styles.hint }, t('channelHint')),
      )
    }

    /**
     * 错误边界：插件渲染或运行时抛错时兜底，避免拖垮 composer 整棵子树。
     *
     * 为什么需要：本插件注册在 `conversation.input.right` 插槽，该插槽位于输入框
     * （composer）区域。React 中一个组件抛错会卸载整棵父树，导致输入框与工作区
     * 面板一起消失、必须刷新页面才能恢复。包一层 error boundary 后，插件自身
     * 出错只显示一个小标记，界面其余部分不受影响。
     */
    class QuotaBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError() {
        return { failed: true }
      }

      componentDidCatch(error) {
        // 只记录到控制台，不打扰用户。
        try {
          console.error('[dsh-quota] 渲染失败，已降级显示：', error)
        } catch {
          /* console 不可用 */
        }
      }

      render() {
        if (this.state.failed) {
          return React.createElement(
            'span',
            {
              style: styles.muted,
              title: 'dsh-quota 渲染失败，刷新页面可重试',
            },
            '!',
          )
        }
        return this.props.children
      }
    }

    function QuotaBadge() {
      const [state, setState] = useState(null)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)
      const [open, setOpen] = useState(false)
      const [accountId, setAccountId] = useState(readStoredAccount)
      const rootRef = useRef(null)

      const load = useCallback(async (force) => {
        try {
          setError(null)
          setBusy(true)
          setState(await fetchState(force === true))
        } catch (reason) {
          setError(reason && reason.message ? reason.message : String(reason))
        } finally {
          setBusy(false)
        }
      }, [])

      const chooseAccount = useCallback((id) => {
        setAccountId(id)
        writeStoredAccount(id)
      }, [])

      useEffect(() => {
        void load(false)
        const timer = setInterval(() => {
          if (!open) void load(false)
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [load, open])

      // 点面板外部 / Esc 收起：与官方 ContextMeter 相同的收敛方式。
      useEffect(() => {
        if (!open) return
        const onPointerDown = (event) => {
          if (event.target instanceof Node && rootRef.current && rootRef.current.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      // 宿主返回 accounts（多账号）后优先用它；旧宿主只有 opencodego 时按单账号用。
      const accountList =
        state === null
          ? []
          : Array.isArray(state.accounts) && state.accounts.length > 0
            ? state.accounts
            : state.opencodego
              ? [{ id: 'default', label: t('accountFallback'), ...state.opencodego }]
              : []
      const defaultAccount =
        accountList.find((account) => account.id === (state && state.defaultAccountId)) || accountList[0] || null
      const activeAccount = accountList.find((account) => account.id === accountId) || defaultAccount
      const go = activeAccount
      const windows = go && go.status === 'ok' && go.windows ? go.windows : null



      // 胶囊读数：三个窗口。
      let summary = null
      let tone = 'var(--dsw-alias-label-tertiary, rgba(128,128,128,.8))'
      if (error !== null) {
        summary = React.createElement('span', { style: { ...styles.muted, ...styles.err } }, '!')
        tone = 'var(--dsw-alias-state-error-primary, #e5484d)'
      } else if (windows !== null) {
        // 胶囊颜色取**三个窗口里百分比最高**的那个：真正的风险信号是
        // 「哪个窗口最接近上限」，而不是固定的 monthly —— 周一刚重置时
        // monthly 很低但 rolling/weekly 可能已经满，旧写法会把危险显示成正常。
        const worstPercent = Math.max(
          0,
          ...['rolling', 'weekly', 'monthly'].map((key) =>
            windows[key] ? effectivePercent(windows[key]) : 0,
          ),
        )
        tone = fillColor(worstPercent)
        const parts = []
        for (const [key, label] of [
          ['rolling', t('window5h')],
          ['weekly', t('weekly')],
          ['monthly', t('monthly')],
        ]) {
          const window = windows[key]
          if (!window) continue
          if (parts.length > 0) parts.push(React.createElement('span', { key: `sep-${key}`, style: styles.sep }, '·'))
          parts.push(React.createElement('span', { key: `label-${key}`, style: styles.muted }, label))
          parts.push(
            React.createElement(
              'span',
              { key },
              fmtWindowPercent(window),
            ),
          )
        }
        if (accountList.length > 1 && activeAccount) {
          parts.unshift(
            React.createElement('span', { key: 'account', style: styles.accountTag }, activeAccount.label || activeAccount.id),
            React.createElement('span', { key: 'account-sep', style: styles.sep }, '·'),
          )
        }
        summary = parts
      } else if (state !== null && go !== null) {
        summary = React.createElement('span', { style: styles.muted }, statusText(go))
        tone = 'var(--dsw-alias-state-warning-primary, #e6a23c)'
      } else {
        summary = React.createElement('span', { style: styles.muted }, t('loading'))
      }

      const trigger = React.createElement(
        'button',
        {
          type: 'button',
          style: { ...styles.trigger, ...(busy ? styles.busy : {}) },
          onClick: () => setOpen((current) => !current),
          'aria-label': t('title'),
          'aria-expanded': open,
          title: t('openHint'),
        },
        React.createElement('span', { style: { ...styles.dot, background: tone } }),
        busy && state === null ? React.createElement('span', { style: styles.muted }, t('loading')) : summary,
      )

      if (!open) return React.createElement('div', { ref: rootRef, style: styles.root }, trigger)

      const panel = React.createElement(
        'div',
        { style: styles.panel, role: 'dialog', 'aria-label': t('title') },
        React.createElement(
          'div',
          { style: styles.panelHead },
          React.createElement('span', { style: styles.panelTitle }, t('title')),
          React.createElement(
            'span',
            { style: { ...styles.muted, fontSize: 11 } },
            state ? fmtClock(state.fetchedAt) : '—',
          ),
        ),

        // 多账号时切换展示哪个账号的官方额度；单账号或旧快照不渲染这一行。
        accountList.length > 1
          ? React.createElement(
              'div',
              { style: styles.accountBar, role: 'group', 'aria-label': t('switchAccount') },
              accountList.map((account) => {
                const selected = activeAccount !== null && account.id === activeAccount.id
                return React.createElement(
                  'button',
                  {
                    key: account.id,
                    type: 'button',
                    style: { ...styles.accountTab, ...(selected ? styles.accountTabActive : {}) },
                    'aria-pressed': selected,
                    onClick: () => chooseAccount(account.id),
                  },
                  account.label || account.id,
                  account.id === (state ? state.defaultAccountId : null)
                    ? React.createElement('span', { style: styles.defaultMark }, ` ${t('defaultAccount')}`)
                    : null,
                )
              }),
            )
          : null,

        // Go 窗口额度
        React.createElement(
          'div',
          { style: styles.group },
          React.createElement('div', { style: styles.groupTitle }, t('goTitle')),
          windows !== null
            ? React.createElement(
                'div',
                null,
                React.createElement(WindowRow, {
                  label: t('window5h'),
                  window: windows.rolling,
                }),
                React.createElement(WindowRow, {
                  label: t('weekly'),
                  window: windows.weekly,
                }),
                React.createElement(WindowRow, {
                  label: t('monthly'),
                  window: windows.monthly,
                }),
              )
            : React.createElement('div', { style: styles.muted }, go === null ? t('loading') : statusText(go)),
          React.createElement(
            'div',
            { style: styles.hint },
            t('goHint'),
          ),
        ),

        // 跟随顶部账号标签：只显示当前选中账号的「我 / 其他人 / 官方总量估算」。
        React.createElement(ChannelUsageSection, {
          account: activeAccount,
          spend: state ? state.spend : null,
          multi: accountList.length > 1,
        }),

        error !== null ? React.createElement('div', { style: { ...styles.err, marginTop: 10 } }, error) : null,
        React.createElement(
          'div',
          { style: styles.foot },
          React.createElement(
            'span',
            { style: { ...styles.muted, fontSize: 11 } },
            state ? `TTL ${Math.round((state.ttlMs || 0) / 1000)}s` : '',
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              style: { ...styles.btn, ...(busy ? styles.busy : {}) },
              onClick: () => void load(true),
              disabled: busy,
            },
            busy ? t('refreshing') : t('refresh'),
          ),
        ),
      )

      return React.createElement('div', { ref: rootRef, style: styles.root }, trigger, panel)
    }

    /** 带错误边界的插件根组件。 */
    function QuotaGuard() {
      return React.createElement(QuotaBoundary, null, React.createElement(QuotaBadge, null))
    }

    // --- 插件入口 ------------------------------------------------------------------

    function apply(ctx) {
      const locale = ctx.get('locale')
      if (locale) {
        localeService = locale
        try {
          ctx.effect(() => locale.register(NS, { zh: dict.zh, en: dict.en }), 'dsh-quota: 文案')
        } catch {
          /* 命名空间已注册：沿用既有文案 */
        }
      } else {
        ctx.inject(['locale'], (sub) => {
          localeService = sub.locale
          try {
            sub.effect(() => sub.locale.register(NS, { zh: dict.zh, en: dict.en }), 'dsh-quota: 文案')
          } catch {
            /* ignore */
          }
        })
      }

      // conversation.input.right 是 list slot：节点直接落在 composer 底部工具行里，
      // 也就是输入框下方、模型选择器与上下文表左侧的右侧区域。
      ctx.slots.inject('conversation.input.right', () =>
        ctx.slots.register(
          {
            name: 'conversation.input.right',
            id: 'dsh-quota',
            order: 30,
            label: () => t('label'),
            locale: NS,
          },
          QuotaGuard,
        ),
      )

      ctx.inject(['locale', 'uiWorkspace'], (scope) => usageStats.apply(scope, QuotaBoundary))
    }

    return { apply, inject: ['slots'] }
  },
})
