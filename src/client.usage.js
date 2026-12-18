/**
 * Local usage page for dsh-quota, adapted from inezmitche46-maker/dsh-usage-stats (MIT).
 *
 * Registers a sidebar entry and its `main` panel: one page that aggregates the
 * provider-reported token usage of EVERY persisted session in this profile —
 * totals, peak, streaks, a daily trend, per-model usage
 * and the session ranking.
 *
 * The Host half folds the checkpointed `tokenUsage` rows and serves the result
 * at `/__dsh-quota/usage-summary`; this module only renders it (and refetches on
 * demand). The daily trend groups sessions by last active day; the cache
 * panel groups recorded model responses by their local response date.
 */
window.__ModuleLoader__.load({
  id: 'dsh-quota',
  chunk: 'client.usage.js',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Locale namespace owned by this bundle. */
    const NS = 'dsh-quota-usage';
    /** `main` panel key and `sidebar.panellist` id: one identity for both slots. */
    const PANEL_ID = 'usage-stats';
    /** Summary endpoint served by this bundle's Host half. */
    const SUMMARY_URL = '/__dsh-quota/usage-summary';
    /** Milliseconds in one local day (the page never spans a DST boundary). */
    const DAY_MS = 86400000;
    /** Prompt/output usage bucket colors, shared with the token-pill plugin. */
    const CACHE_TINTS = {
      input: 'var(--dsw-static-blue-450)',
      cacheRead: 'var(--dsw-alias-state-success-primary)',
      cacheWrite: '#a78bfa',
      output: 'var(--dsw-alias-state-warn-primary)',
    };

    /** Simplified Chinese dictionary and key-set source of truth. */
    const zh = {
      panel: '使用统计',
      'panel.chip': '应用用量',
      subtitle: '每日趋势按会话最后活跃日归集。',
      refresh: '刷新',
      updated: '更新于 {time}',
      'state.loading': '正在读取统计…',
      'state.error': '读取统计失败：{message}',
      'state.empty': '还没有可展示的数据：本机暂无已落盘的会话用量。',
      'card.total': '累计 Token 数',
      'card.peak': '峰值 Token 数',
      'card.sessions': '有用量会话',
      'card.current': '当前连续天数',
      'card.longest': '最长连续天数',
      'card.hint.peak': '单会话最高',
      'card.hint.sessions': '共 {count} 个检查点',
      'card.hint.days': '天',
      'card.hint.mix': '输入 {input} · 缓存读取 {cacheRead} · 输出 {output}',
      'trend.usage': '{tokens} Token',
      'trend.activity': '{sessions} 个会话 · {turns} 轮',
      'trend.title': '每日 Token 趋势',
      'trend.range7': '近 7 日',
      'trend.range30': '近 30 日',
      'trend.total': '区间合计 {tokens} tok',
      'cache.title': '每日缓存命中',
      'cache.date': '日期 {date}',
      'cache.month': '{year} 年 {month} 月',
      'cache.previousMonth': '上个月',
      'cache.nextMonth': '下个月',
      'cache.weekdays': '一 二 三 四 五 六 日',
      'cache.calendarLegend': '命中率 / 缓存读取量（Token）',
      'cache.empty': '该日没有可展示的会话用量。',
      'cache.unavailable': '暂时无法读取本机会话用量，请刷新后重试。',
      'cache.rate': '缓存命中率',
      'cache.formula': '缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）',
      'cache.read': '缓存读取',
      'cache.input': '未缓存输入',
      'cache.write': '缓存写入',
      'cache.output': '输出',
      'cache.tokens': '{tokens} tok · {share}',
      'cache.meta': '该日 {sessions} 个会话 · {turns} 轮 · {steps} 步 · 合计 {tokens} tok',
      'model.title': '模型用量',
      'model.count': '{count} 个模型 · 缓存命中 {percent}',
      'model.sessions': '{count} 个会话',
      'sessions.title': '会话用量',
      'sessions.meta': '共 {total} 个会话 · 显示前 {shown}',
      'sessions.session': '会话',
      'sessions.model': '模型',
      'sessions.tokens': 'Token',
      'sessions.time': '最后活跃',
      empty: '当前区间暂无可展示的用量数据。',
      today: '今天',
      yesterday: '昨天',
      'number.groupSeparator': ',',
      'number.thousand': '{value}k',
      'number.million': '{value}M',
      'number.billion': '{value}B',
    };

    /** English dictionary; every key of `zh` appears here too. */
    const en = {
      panel: 'Usage',
      'panel.chip': 'Local usage',
      subtitle: 'The daily trend groups each session by its last active day.',
      refresh: 'Refresh',
      updated: 'Updated {time}',
      'state.loading': 'Reading usage…',
      'state.error': 'Could not read usage: {message}',
      'state.empty': 'Nothing to show yet: no session usage is stored on this machine.',
      'card.total': 'Total tokens',
      'card.peak': 'Peak tokens',
      'card.sessions': 'Sessions with usage',
      'card.current': 'Current streak',
      'card.longest': 'Longest streak',
      'card.hint.peak': 'single session',
      'card.hint.sessions': '{count} checkpoints',
      'card.hint.days': 'days',
      'card.hint.mix': 'input {input} · cached {cacheRead} · output {output}',
      'trend.usage': '{tokens} tokens',
      'trend.activity': '{sessions} sessions · {turns} turns',
      'trend.title': 'Daily token trend',
      'trend.range7': 'Last 7 days',
      'trend.range30': 'Last 30 days',
      'trend.total': '{tokens} tok in range',
      'cache.title': 'Daily cache hit',
      'cache.date': 'Date {date}',
      'cache.month': '{year}-{month}',
      'cache.previousMonth': 'Previous month',
      'cache.nextMonth': 'Next month',
      'cache.weekdays': 'Mon Tue Wed Thu Fri Sat Sun',
      'cache.calendarLegend': 'Hit rate / cache reads (tokens)',
      'cache.empty': 'No session usage to show for this day.',
      'cache.unavailable': 'Local session usage could not be read. Refresh to try again.',
      'cache.rate': 'Cache hit rate',
      'cache.formula': 'Cache read ÷ (uncached input + cache read + cache write)',
      'cache.read': 'Cache read',
      'cache.input': 'Uncached input',
      'cache.write': 'Cache write',
      'cache.output': 'Output',
      'cache.tokens': '{tokens} tok · {share}',
      'cache.meta': '{sessions} sessions · {turns} turns · {steps} steps · {tokens} tok total',
      'model.title': 'Model usage',
      'model.count': '{count} models · cache hit {percent}',
      'model.sessions': '{count} sessions',
      'sessions.title': 'Session usage',
      'sessions.meta': '{total} sessions · top {shown}',
      'sessions.session': 'Session',
      'sessions.model': 'Model',
      'sessions.tokens': 'Tokens',
      'sessions.time': 'Last active',
      empty: 'No usage data to show in this range.',
      today: 'Today',
      yesterday: 'Yesterday',
      'number.groupSeparator': ',',
      'number.thousand': '{value}k',
      'number.million': '{value}M',
      'number.billion': '{value}B',
    };

    // ------------------------------------------------------------ formatting

    /**
     * Local midnight of one instant.
     * @param ts - epoch milliseconds.
     * @returns epoch milliseconds of that local day's 00:00.
     */
    function startOfDay(ts) {
      const date = new Date(ts);
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    }

    /**
     * Stable local day key.
     * @param ts - epoch milliseconds.
     * @returns `YYYY-MM-DD` in local time.
     */
    function dayKeyOf(ts) {
      const date = new Date(ts);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }

    /**
     * Group an integer with the locale's separator.
     * @param value - count.
     * @param t - locale seat.
     * @returns grouped digits.
     */
    function grouped(value, t) {
      const digits = String(Math.max(0, Math.round(value)));
      return digits.replace(/\B(?=(\d{3})+(?!\d))/g, t('number.groupSeparator'));
    }

    /**
     * Compact token count: 1.2k / 45.3M / 9.0B.
     * @param value - token count.
     * @param t - locale seat.
     * @returns compact display string.
     */
    function compact(value, t) {
      const scaled = (candidate) => (candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10));
      if (value < 1e3) return String(Math.round(value));
      if (value < 1e6) return t('number.thousand', { value: scaled(value / 1e3) });
      if (value < 1e9) return t('number.million', { value: scaled(value / 1e6) });
      return t('number.billion', { value: scaled(value / 1e9) });
    }

    /**
     * Share of one value in a total.
     * @param part - numerator.
     * @param total - denominator.
     * @returns one-decimal percentage text, or an em dash at zero total.
     */
    function percent(part, total) {
      if (total <= 0) return '—';
      const share = (part / total) * 100;
      if (share > 0 && share < 0.1) return '<0.1%';
      return `${share >= 10 ? Math.round(share) : Math.round(share * 10) / 10}%`;
    }

    /**
     * Cache-hit share over prompt input tokens (cache reads count as hits;
     * uncached input and cache writes count as misses; output is excluded).
     * @param day - local response totals for the selected date.
     * @returns a one-decimal percentage, or an em dash when nothing was sent.
     */
    function cacheRate(day) {
      const promptTotal = day.input + day.cacheRead + day.cacheWrite;
      if (!(promptTotal > 0)) return '—';
      const rate = Math.max(0, Math.min(100, (day.cacheRead / promptTotal) * 100));
      return `${rate.toFixed(1)}%`;
    }

    /**
     * Short clock/day label for one instant.
     * @param ts - epoch milliseconds.
     * @param now - current epoch milliseconds.
     * @param t - locale seat.
     * @returns `HH:mm` today, `Yesterday HH:mm`, or `MM-DD`.
     */
    function whenLabel(ts, now, t) {
      if (!(ts > 0)) return '—';
      const date = new Date(ts);
      const hm = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      if (startOfDay(ts) === startOfDay(now)) return `${t('today')} ${hm}`;
      if (startOfDay(ts) === startOfDay(now) - DAY_MS) return `${t('yesterday')} ${hm}`;
      return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${hm}`;
    }

    // -------------------------------------------------------------- charting

    /**
     * Index the payload's sparse daily rows.
     * @param daily - `[{ date, tokens, sessions }]` from the summary.
     * @returns day key → bucket map.
     */
    function indexDaily(daily) {
      const map = new Map();
      for (const row of Array.isArray(daily) ? daily : []) {
        if (typeof row?.date !== 'string') continue;
        map.set(row.date, { tokens: row.tokens ?? 0, sessions: row.sessions ?? 0, turns: row.turns ?? 0 });
      }
      return map;
    }

    /**
     * One rolling window of daily totals ending today.
     * @param byDay - day buckets keyed by `YYYY-MM-DD`.
     * @param range - number of days.
     * @param now - current epoch milliseconds.
     * @returns per-day points and the window maximum.
     */
    function buildTrend(byDay, range, now) {
      const today = startOfDay(now);
      const points = [];
      let max = 0;
      let total = 0;
      for (let offset = range - 1; offset >= 0; offset -= 1) {
        const ts = today - offset * DAY_MS;
        const bucket = byDay.get(dayKeyOf(ts));
        const tokens = bucket?.tokens ?? 0;
        max = Math.max(max, tokens);
        total += tokens;
        points.push({ ts, tokens, sessions: bucket?.sessions ?? 0, turns: bucket?.turns ?? 0 });
      }
      return { points, max, total };
    }

    // ------------------------------------------------------------ components

    /**
     * One headline figure.
     * @param props.label - figure name.
     * @param props.value - display value.
     * @param props.hint - optional secondary line.
     * @param props.title - optional tooltip.
     */
    function StatCard({ label, value, hint, title }) {
      return h(
        'div',
        { className: 'us-card', title },
        h('span', { className: 'us-cardValue' }, value),
        h('span', { className: 'us-cardLabel' }, label),
        hint !== undefined ? h('span', { className: 'us-cardHint' }, hint) : null,
      );
    }

    /**
     * A pill segmented control.
     * @param props.options - `[{ id, label }]`.
     * @param props.value - selected id.
     * @param props.onChange - selection callback.
     * @param props.ariaLabel - accessible group name.
     */
    function Segmented({ options, value, onChange, ariaLabel }) {
      return h(
        'div',
        { className: 'us-seg', role: 'group', 'aria-label': ariaLabel },
        options.map((option) => h(
          'button',
          {
            key: option.id,
            type: 'button',
            className: 'us-segBtn',
            'aria-pressed': value === option.id,
            onClick: () => onChange(option.id),
          },
          option.label,
        )),
      );
    }

    /**
     * Daily bar chart for the selected window.
     * @param props.trend - result of `buildTrend`.
     * @param props.range - window length in days.
     * @param props.t - locale seat.
     */
    function TrendChart({ trend, range, t }) {
      if (trend.max <= 0) return h('div', { className: 'us-empty' }, t('empty'));
      const labelEvery = range > 10 ? 5 : 1;
      return h(
        'div',
        { className: 'us-trend' },
        trend.points.map((point, index) => {
          const date = new Date(point.ts);
          const showLabel = (range - 1 - index) % labelEvery === 0;
          return h(
            'div',
            {
              key: point.ts,
              className: 'us-trendCol',
            },
            h(
              'div',
              { className: 'us-trendTrack' },
              h('span', {
                className: point.tokens > 0 ? 'us-bar' : 'us-bar us-barEmpty',
                style: { height: point.tokens > 0 ? `${Math.max(2, (point.tokens / trend.max) * 100)}%` : '2%' },
              }),
            ),
            h('span', { className: 'us-trendLabel' },
              showLabel ? `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}` : ''),
            h('div', {
              className: 'us-trendTip',
              style: { '--us-tip-position': `${((index + 0.5) / range) * 100}%` },
            },
            h('span', null, dayKeyOf(point.ts)),
            h('strong', null, t('trend.usage', { tokens: grouped(point.tokens, t) })),
            h('span', null, t('trend.activity', { sessions: point.sessions, turns: point.turns }))),
          );
        }),
      );
    }

    function CacheCalendar({ selectedDate, today, byDate, onSelect, t }) {
      const [month, setMonth] = React.useState(() => new Date(`${selectedDate.slice(0, 7)}-01T00:00:00`));
      const year = month.getFullYear();
      const monthIndex = month.getMonth();
      const firstWeekday = (month.getDay() + 6) % 7;
      const days = new Date(year, monthIndex + 1, 0).getDate();
      const moveMonth = (offset) => setMonth(new Date(year, monthIndex + offset, 1));

      return h('div', { className: 'us-calendar' },
        h('div', { className: 'us-calendarHead' },
          h('button', { type: 'button', className: 'us-date', onClick: () => moveMonth(-1) }, t('cache.previousMonth')),
          h('strong', null, t('cache.month', { year, month: String(monthIndex + 1).padStart(2, '0') })),
          h('button', {
            type: 'button',
            className: 'us-date',
            disabled: dayKeyOf(month.getTime()).slice(0, 7) >= today.slice(0, 7),
            onClick: () => moveMonth(1),
          }, t('cache.nextMonth'))),
        h('div', { className: 'us-calendarLegend' }, t('cache.calendarLegend')),
        h('div', { className: 'us-calendarGrid' },
          t('cache.weekdays').split(' ').map((name) => h('span', { key: name, className: 'us-calendarWeekday' }, name)),
          Array.from({ length: days }, (_, index) => {
            const date = dayKeyOf(new Date(year, monthIndex, index + 1).getTime());
            const day = byDate.get(date);
            return h('button', {
              type: 'button',
              key: date,
              className: date === selectedDate ? 'us-calendarDay us-calendarSelected' : 'us-calendarDay',
              disabled: date > today,
              style: index === 0 ? { gridColumnStart: firstWeekday + 1 } : undefined,
              onClick: () => onSelect(date),
            },
            h('span', { className: 'us-calendarDate' }, index + 1),
            h('span', { className: 'us-calendarRate' }, day ? cacheRate(day) : '—'),
            day && h('span', { className: 'us-calendarTokens' }, compact(day.cacheRead, t)));
          })),
      );
    }

    /**
     * Per-model usage bars.
     * @param props.models - model buckets sorted by tokens.
     * @param props.total - all-session token total.
     * @param props.t - locale seat.
     */
    function ModelUsage({ models, total, t }) {
      if (models.length === 0) return h('div', { className: 'us-empty' }, t('empty'));
      const max = models[0].tokens;
      return h(
        'div',
        { className: 'us-models' },
        models.map((model) => h(
          'div',
          { key: model.key === '' ? 'unknown' : model.key, className: 'us-model' },
          h('span', { className: 'us-modelName', title: model.key }, model.key === '' ? '—' : model.key),
          h('span', { className: 'us-modelTrack' },
            h('span', { className: 'us-modelFill', style: { width: `${Math.max(1, (model.tokens / max) * 100)}%` } })),
          h('span', { className: 'us-modelTokens' }, `${compact(model.tokens, t)} tok`),
          h('span', { className: 'us-modelShare' }, percent(model.tokens, total)),
          h('span', { className: 'us-modelCount' }, t('model.sessions', { count: model.sessions })),
        )),
      );
    }

    /**
     * Selected day's cache-hit rate plus the four token buckets.
     *
     * Hit rate follows the composer token pill's definition: cache reads over
     * prompt input (uncached input + cache read + cache write). Output is not
     * part of the denominator.
     *
     * @param props.day - indexed daily bucket for the selected date, or null.
     * @param props.t - locale seat.
     */
    function DailyCacheHit({ day, t }) {
      const buckets = [
        { key: 'cacheRead', label: t('cache.read'), value: day.cacheRead },
        { key: 'input', label: t('cache.input'), value: day.input },
        { key: 'cacheWrite', label: t('cache.write'), value: day.cacheWrite },
        { key: 'output', label: t('cache.output'), value: day.output },
      ];
      return h(
        'div',
        { className: 'us-cache' },
        h(
          'div',
          { className: 'us-cacheHero' },
          h('span', { className: 'us-cacheRate' }, cacheRate(day)),
          h('span', { className: 'us-cacheRateLabel' }, t('cache.rate')),
          h('span', { className: 'us-cacheFormula' }, t('cache.formula')),
        ),
        h(
          'div',
          { className: 'us-cacheDetail' },
          h(
            'div',
            { className: 'us-cacheBar', 'aria-hidden': true },
            buckets
              .filter((bucket) => bucket.value > 0)
              .map((bucket) => h('span', {
                key: bucket.key,
                className: 'us-cacheSeg',
                style: {
                  width: `${(bucket.value / day.tokens) * 100}%`,
                  background: CACHE_TINTS[bucket.key],
                },
              })),
          ),
          h(
            'div',
            { className: 'us-cacheGrid' },
            buckets.map((bucket) => h(
              'div',
              { key: bucket.key, className: 'us-cacheItem' },
              h(
                'span',
                { className: 'us-cacheLabel' },
                h('span', { className: 'us-cacheSwatch', style: { background: CACHE_TINTS[bucket.key] } }),
                bucket.label,
              ),
              h('span', { className: 'us-cacheValue' },
                t('cache.tokens', {
                  tokens: compact(bucket.value, t),
                  share: percent(bucket.value, day.tokens),
                })),
            )),
          ),
          h('span', { className: 'us-cacheMeta' },
            t('cache.meta', {
              sessions: day.sessions,
              turns: day.turns,
              steps: day.steps,
              tokens: compact(day.tokens, t),
            })),
        ),
      );
    }

    /**
     * Session ranking with a jump-to-session action.
     * @param props.sessions - sessions ordered by tokens.
     * @param props.openSession - navigation callback, or undefined.
     * @param props.now - current epoch ms.
     * @param props.t - locale seat.
     */
    function SessionTable({ sessions, openSession, now, t }) {
      if (sessions.length === 0) return h('div', { className: 'us-empty' }, t('empty'));
      return h(
        'div',
        { className: 'us-rows' },
        sessions.map((session) => h(
          'button',
          {
            key: session.id,
            type: 'button',
            className: 'us-row',
            onClick: openSession === undefined ? undefined : () => openSession(session.id),
            title: session.title === '' ? session.cwd : session.title,
          },
          h('span', { className: 'us-rowTitle' }, session.title === '' ? (session.cwd || session.id) : session.title),
          h('span', { className: 'us-rowMeta' }, session.model === '' ? '—' : `${session.provider}/${session.model}`),
          h('span', { className: 'us-rowTokens' }, `${compact(session.tokens, t)} tok`),
          h('span', { className: 'us-rowMeta' }, whenLabel(session.lastActiveAt, now, t)),
        )),
      );
    }

    /** Component-local styles, rendered as an element so unmounting removes them. */
    const CSS = [
      '.us-page{height:100%;overflow-y:auto;padding:26px 32px 44px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}',
      '.us-inner{max-width:1060px;margin:0 auto;display:flex;flex-direction:column;gap:16px}',
      '.us-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.us-title{margin:0;font-size:22px;line-height:30px;font-weight:600}',
      '.us-chip{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:2px 10px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-1)}',
      '.us-headRight{margin-left:auto;display:inline-flex;align-items:center;gap:10px}',
      '.us-updated{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption)}',
      '.us-refresh{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.us-refresh:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.us-refresh:disabled{opacity:.5;cursor:default}',
      '.us-refresh:focus-visible{outline:2px solid var(--dsw-static-blue-500);outline-offset:1px}',
      '.us-sub{margin:8px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.us-cards{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px}',
      '@media (max-width:1180px){.us-cards{grid-template-columns:repeat(3,minmax(0,1fr))}}',
      '.us-card{box-sizing:border-box;display:flex;flex-direction:column;gap:4px;padding:14px 16px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1)}',
      '.us-cardValue{font-size:20px;line-height:26px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.us-cardLabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.us-cardHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption)}',
      '.us-panel{box-sizing:border-box;padding:16px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1)}',
      '.us-panelHead{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}',
      '.us-panelTitle{font-size:14px;line-height:22px;font-weight:500}',
      '.us-panelMeta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.us-seg{display:inline-flex;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-base)}',
      '.us-segBtn{padding:2px 10px;border:0;border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:12px;line-height:18px;cursor:pointer}',
      '.us-segBtn:hover{color:var(--dsw-alias-label-primary)}',
      '.us-segBtn[aria-pressed="true"]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.us-segBtn:focus-visible{outline:2px solid var(--dsw-static-blue-500);outline-offset:1px}',
      '.us-trend{position:relative;display:flex;align-items:flex-end;gap:4px;height:150px}',
      '.us-trendCol{flex:1 1 0;min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:6px;height:100%}',
      '.us-trendTrack{display:flex;align-items:flex-end;justify-content:center;width:100%;height:100%;min-height:0}',
      '.us-bar{display:block;width:100%;max-width:26px;border-radius:3px 3px 0 0;background:var(--dsw-static-blue-500)}',
      '.us-barEmpty{background:var(--dsw-alias-border-l2)}',
      '.us-trendLabel{height:12px;flex:none;font-size:10px;line-height:12px;color:var(--dsw-alias-label-caption);white-space:nowrap}',
      '.us-trendTip{--us-tip-width:min(168px,100%);position:absolute;z-index:1;top:4px;left:clamp(0px,calc(var(--us-tip-position) - var(--us-tip-width) / 2),calc(100% - var(--us-tip-width)));box-sizing:border-box;width:var(--us-tip-width);display:none;gap:2px;padding:8px 10px;pointer-events:none;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);box-shadow:0 4px 14px rgba(0,0,0,.15);font-size:12px;line-height:17px;font-variant-numeric:tabular-nums}',
      '.us-trendCol:hover .us-trendTip{display:grid}',
      '.us-trendCol:hover .us-bar:not(.us-barEmpty){background:var(--dsw-static-blue-450)}',
      '.us-date{font:inherit;font-size:12px;line-height:18px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;cursor:pointer}',
      '.us-date:hover:not(:disabled),.us-calendarDay:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.us-date:disabled,.us-calendarDay:disabled{opacity:.45;cursor:default}',
      '.us-calendar{max-width:510px;margin:0 0 16px auto;padding:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-base)}',
      '.us-calendarHead{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:13px}',
      '.us-calendarLegend,.us-calendarWeekday{font-size:11px;color:var(--dsw-alias-label-secondary)}',
      '.us-calendarLegend{padding:8px 0 4px}',
      '.us-calendarGrid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}',
      '.us-calendarWeekday{text-align:center;line-height:20px}',
      '.us-calendarDay{display:flex;flex-direction:column;align-items:center;gap:1px;min-width:0;min-height:53px;padding:3px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11px;line-height:14px;font-variant-numeric:tabular-nums;cursor:pointer}',
      '.us-calendarSelected{border-color:var(--dsw-static-blue-500);background:var(--dsw-alias-interactive-bg-hover)}',
      '.us-calendarDate{font-weight:600}',
      '.us-calendarRate{color:var(--dsw-alias-state-success-primary);font-weight:600}',
      '.us-calendarTokens{font-size:10px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.us-cache{display:grid;grid-template-columns:minmax(180px,240px) minmax(0,1fr);gap:20px;align-items:center}',
      '@media (max-width:760px){.us-cache{grid-template-columns:1fr}}',
      '.us-cacheHero{display:flex;flex-direction:column;gap:2px;min-width:0}',
      '.us-cacheRate{font-size:32px;line-height:38px;font-weight:600;font-variant-numeric:tabular-nums}',
      '.us-cacheRateLabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.us-cacheFormula{font-size:11px;line-height:16px;color:var(--dsw-alias-label-caption)}',
      '.us-cacheDetail{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.us-cacheBar{display:flex;gap:1px;height:10px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover)}',
      '.us-cacheSeg{display:block;height:100%;min-width:2px}',
      '.us-cacheGrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}',
      '@media (max-width:760px){.us-cacheGrid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '.us-cacheItem{display:flex;flex-direction:column;gap:1px;min-width:0}',
      '.us-cacheLabel{display:flex;align-items:center;min-width:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.us-cacheSwatch{flex:none;width:8px;height:8px;margin-right:5px;border-radius:2px}',
      '.us-cacheValue{font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.us-cacheMeta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.us-models{display:flex;flex-direction:column;gap:10px}',
      '.us-model{display:grid;grid-template-columns:minmax(120px,1fr) minmax(80px,1.4fr) auto 48px auto;gap:4px 12px;align-items:center;font-size:13px;line-height:20px}',
      '.us-modelName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.us-modelTrack{overflow:hidden;height:6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover)}',
      '.us-modelFill{display:block;height:100%;border-radius:999px;background:var(--dsw-static-blue-500)}',
      '.us-modelTokens{font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.us-modelShare{font-variant-numeric:tabular-nums;text-align:right;color:var(--dsw-alias-label-secondary)}',
      '.us-modelCount{font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.us-rows{display:flex;flex-direction:column;max-height:340px;overflow-y:auto;margin:0 -8px}',
      '.us-row{display:grid;grid-template-columns:minmax(0,1fr) 180px auto 120px;gap:12px;align-items:center;width:100%;padding:7px 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer}',
      '.us-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.us-rowHead{cursor:default;padding-top:0;padding-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-l2);border-radius:0;margin-bottom:2px}',
      '.us-rowHead:hover{background:transparent}',
      '.us-rowHead .us-rowTitle,.us-rowHead .us-rowMeta,.us-rowHead .us-rowTokens{font-size:11px;color:var(--dsw-alias-label-caption)}',
      '.us-row:focus-visible{outline:2px solid var(--dsw-static-blue-500);outline-offset:-2px}',
      '.us-rowTitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px}',
      '.us-rowMeta{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.us-rowTokens{font-size:12px;line-height:18px;font-variant-numeric:tabular-nums;text-align:right}',
      '.us-empty{padding:28px;border:1px dashed var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary)}',
    ].join('\n');

    /**
     * The statistics page.
     * @param props.t - locale seat.
     * @param props.openSession - navigation callback for a session row.
     */
    function UsageStatsPage({ t, openSession }) {
      const [state, setState] = React.useState({ phase: 'loading', data: null });
      const [range, setRange] = React.useState(30);
      const [selectedDate, setSelectedDate] = React.useState('');
      const [showCalendar, setShowCalendar] = React.useState(false);

      const load = React.useCallback(() => {
        let cancelled = false;
        setState((previous) => ({ phase: 'loading', data: previous.data }));
        fetch(SUMMARY_URL, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          .then((response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json();
          })
          .then((data) => {
            if (!cancelled) setState({ phase: 'ready', data });
          })
          .catch((error) => {
            if (!cancelled) setState({ phase: 'error', data: null, message: String(error?.message ?? error) });
          });
        return () => {
          cancelled = true;
        };
      }, []);

      React.useEffect(() => load(), [load]);

      const now = Date.now();
      const data = state.data;
      const byDay = React.useMemo(() => indexDaily(data?.daily), [data]);
      const trend = React.useMemo(() => buildTrend(byDay, range, now), [byDay, range, now]);
      const cacheDaily = Array.isArray(data?.cacheDaily) ? data.cacheDaily : null;
      const cacheByDate = React.useMemo(() => new Map(cacheDaily?.map((day) => [day.date, day])), [cacheDaily]);
      const todayKey = dayKeyOf(now);
      const activeDate = selectedDate || todayKey;
      const selectedDay = cacheByDate.get(activeDate);

      const cachePanel = h(
        'section',
        { className: 'us-panel' },
        h('div', { className: 'us-panelHead' },
          h('span', { className: 'us-panelTitle' }, t('cache.title')),
          h('button', {
            className: 'us-date',
            type: 'button',
            onClick: () => setShowCalendar((open) => !open),
          }, t('cache.date', { date: activeDate }))),
        showCalendar && h(CacheCalendar, {
          selectedDate: activeDate,
          today: todayKey,
          byDate: cacheByDate,
          onSelect: (date) => {
            setSelectedDate(date);
            setShowCalendar(false);
          },
          t,
        }),
        selectedDay
          ? h(DailyCacheHit, { day: selectedDay, t })
          : h('div', { className: 'us-empty' }, t(cacheDaily === null ? 'cache.unavailable' : 'cache.empty')),
      );

      const head = h(
        'div',
        { className: 'us-head' },
        h('h1', { className: 'us-title' }, t('panel')),
        h('span', { className: 'us-chip' }, t('panel.chip')),
        h('span', { className: 'us-headRight' },
          data !== null && h('span', { className: 'us-updated' },
            t('updated', { time: whenLabel(data.generatedAt, now, t) })),
          h('button', {
            type: 'button',
            className: 'us-refresh',
            disabled: state.phase === 'loading',
            onClick: load,
          }, t('refresh'))),
      );

      if (data === null) {
        return h(
          'div',
          { className: 'us-page' },
          h('style', null, CSS),
          h('div', { className: 'us-inner' },
            head,
            h('div', { className: 'us-empty' },
              state.phase === 'error' ? t('state.error', { message: state.message ?? '' }) : t('state.loading'))),
        );
      }

      if (data.available !== true || data.counts?.sessions === 0) {
        return h(
          'div',
          { className: 'us-page' },
          h('style', null, CSS),
          h('div', { className: 'us-inner' }, head, cachePanel, h('div', { className: 'us-empty' }, t('state.empty'))),
        );
      }

      const totals = data.totals ?? { tokens: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
      const streak = data.streak ?? { current: 0, longest: 0 };
      const peak = data.peak ?? null;

      return h(
        'div',
        { className: 'us-page' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'us-inner' },
          head,
          cachePanel,
          h(
            'div',
            { className: 'us-cards' },
            h(StatCard, {
              label: t('card.total'),
              value: compact(totals.tokens, t),
              hint: t('card.hint.mix', {
                input: percent(totals.input, totals.tokens),
                cacheRead: percent(totals.cacheRead, totals.tokens),
                output: percent(totals.output, totals.tokens),
              }),
              title: `${grouped(totals.tokens, t)} tok`,
            }),
            h(StatCard, {
              label: t('card.peak'),
              value: peak === null ? '—' : compact(peak.tokens, t),
              hint: peak === null ? undefined : `${compact(peak.tokens, t)} tok`,
              title: peak === null ? undefined : (peak.title || peak.cwd || peak.sessionId),
            }),
            h(StatCard, {
              label: t('card.sessions'),
              value: String(data.counts?.sessions ?? 0),
              hint: t('card.hint.sessions', { count: data.counts?.checkpoints ?? 0 }),
            }),
            h(StatCard, { label: t('card.current'), value: String(streak.current), hint: t('card.hint.days') }),
            h(StatCard, { label: t('card.longest'), value: String(streak.longest), hint: t('card.hint.days') }),
          ),
          h(
            'section',
            { className: 'us-panel' },
            h('div', { className: 'us-panelHead' },
              h('span', { className: 'us-panelTitle' }, t('trend.title')),
              h('span', { className: 'us-panelMeta' }, t('trend.total', { tokens: compact(trend.total, t) })),
              h(Segmented, {
                ariaLabel: t('trend.title'),
                value: String(range),
                onChange: (next) => setRange(Number(next)),
                options: [
                  { id: '7', label: t('trend.range7') },
                  { id: '30', label: t('trend.range30') },
                ],
              })),
            h(TrendChart, { trend, range, t }),
            h('p', { className: 'us-sub' }, t('subtitle')),
          ),
          h(
            'section',
            { className: 'us-panel' },
            h('div', { className: 'us-panelHead' },
              h('span', { className: 'us-panelTitle' }, t('model.title')),
              h('span', { className: 'us-panelMeta' },
                t('model.count', {
                  count: data.models?.length ?? 0,
                  percent: percent(
                    totals.cacheRead,
                    totals.input + totals.cacheRead + (totals.cacheWrite ?? 0),
                  ),
                }))),
            h(ModelUsage, { models: data.models ?? [], total: totals.tokens, t }),
          ),
          h(
            'section',
            { className: 'us-panel' },
            h('div', { className: 'us-panelHead' },
              h('span', { className: 'us-panelTitle' }, t('sessions.title')),
              h('span', { className: 'us-panelMeta' },
                t('sessions.meta', {
                  total: data.counts?.sessions ?? 0,
                  shown: data.sessions?.length ?? 0,
                }))),
            h('div', { className: 'us-row us-rowHead', 'aria-hidden': true },
              h('span', { className: 'us-rowTitle' }, t('sessions.session')),
              h('span', { className: 'us-rowMeta' }, t('sessions.model')),
              h('span', { className: 'us-rowTokens' }, t('sessions.tokens')),
              h('span', { className: 'us-rowMeta' }, t('sessions.time'))),
            h(SessionTable, { sessions: data.sessions ?? [], openSession, now, t }),
          ),
        ),
      );
    }

    /**
     * Sidebar glyph for the panel row.
     * @param props.size - icon edge length in px.
     */
    function PanelIcon({ size }) {
      const edge = size ?? 16;
      return h(
        'svg',
        { width: edge, height: edge, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true, focusable: false },
        h('path', {
          d: 'M3.5 16.5V11.5M8 16.5V7.5M12.5 16.5V4.5M17 16.5V9.5',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
        }),
      );
    }

    return {
      /**
       * Register the panel, its sidebar row and the locale dictionaries.
       * @param ctx - Client plugin context.
       */
      apply(ctx, Boundary) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'usage-stats: dictionaries');
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({
            openSession: (sessionId) => {
              ctx.uiWorkspace.openSession(sessionId);
            },
          }),
        }, (props) => h(Boundary, null, h(UsageStatsPage, props))));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 11,
          locale: NS,
          label: () => t('panel'),
        }, PanelIcon));
      },
    };
  },
});
