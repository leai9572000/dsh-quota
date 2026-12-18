# dsh-quota

> v0.6.0

在 DeepSeek Harness Web GUI 输入框右下角显示 **OpenCode Go 订阅额度**；顶部账号标签会同时切换该账号的额度和用量：

- **今日有后台导出**：`我` = 当前 key 对应服务账号（或成员）的导出值；`其他人` = 同 workspace 其他账号的导出值；
- **官方窗口（5 小时 / 本周 / 本月）**：`我` = 本机会话日志中该 provider 路由的估算；`其他人` = 官方总量估算 − 我；
- **官方总量** = 官方整数百分比 × 当前模型额度。

今日两本账直接取后台导出，能对得上后台；窗口级的两本账用官方总量和本机会话日志估算。

## 多账号配置

在 profile 的 `cordis.patch.yml` 里给 `dsh-quota` 行加配置：

```yaml
- id: dsh-quota
  config:
    accounts:
      - id: mine
        label: 我的
        credentialRef: OPENCODE_API_KEY
        provider: opencode-go
      - id: dongge
        label: 东哥
        credentialRef: OPENCODE_API_KEY_DONGGE
        provider: opencode-go-dongge
        # 可选：plan: go            # go（默认）/ go-plus / go-teams
        # 可选：monthlyAllowanceUsd: 100   # 覆盖该账号 V4.1 Flash 的月额度基数
    defaultAccountId: mine
```

- `credentialRef` 是 `~/.dsh/.credentials.yaml`（或环境变量）里的引用名，密钥只在宿主侧解析。
- `provider` 是 DSH 的模型路由名，用来把会话日志里的用量归到对应账号。
  旧自定义路由 `opencode-go-v41` 没有单独账号时会并入使用 `opencode-go` 的账号。
- `label` 是面板上的渠道名；`defaultAccountId` 是展开面板时默认选中的账号（省略用第一条）。
- 不配置 `accounts` 时保持旧行为：单个账号，读 `OPENCODE_API_KEY`。
- 顶部账号标签切换后，官方额度进度条和下方「本账号用量拆分」会一起切换到所选账号；不再同时铺开所有账号的用量卡。

## 显示什么

胶囊（收起态）：`5 小时 2% · 本周 4% · 本月 10%`（当前选中的官方额度）。
展开后：

1. **OpenCode Go 官方额度**：当前选中账号的 5 小时 / 本周 / 本月进度条、官方整数百分比与重置倒计时。
2. **本账号用量拆分**：只显示顶部当前选中的账号：
   - `我 · 今天`：有导出权限时直接取后台当前 key 的导出金额 + token 总量；没有导出时退回本机会话估算（悬停金额可看输入 / 输出 / 缓存读拆分）；
   - `其他人 · 今天`：后台导出中同 workspace 其他账号的 `≈$金额 · ≈token`；
   - `后台今日合计`：整个 workspace 当日导出总额；
   - `5 小时 / 本周 / 本月`：`我 / 其他人 / 官方约` 三列金额，窗口标签带官方百分比。

没有导出的账号（key 没有 Usage 读取权限）会把「今日其他人」显示为 `—` 并说明原因，
不会显示成 `$0`；它的官方窗口估算（5 小时 / 本周 / 本月）仍会显示。

## 本机使用统计

安装 `dsh-quota` 后，左侧栏的「使用统计」显示本机 DSH 会话的 Token 总量、连续使用天数、每日趋势、模型用量和会话排行。

- **缓存日历**按每条模型响应记录的本地日期分组。月历同时显示当天的命中率与缓存读取量，点日期可看未缓存输入、缓存读取、缓存写入和输出的明细。
- **命中率**为 `缓存读取 ÷（未缓存输入 + 缓存读取 + 缓存写入）`。
- **每日 Token 趋势**按会话最后活跃日汇总会话检查点。悬停柱子可看日期、Token 总数、会话数和轮数。
- 会话移入回收站后，重新统计时会扣除它的用量。恢复会话后，缓存日历会重新读取日志，趋势和总量随会话检查点重建更新。

使用统计界面和检查点汇总改编自 [dsh-usage-stats](https://github.com/inezmitche46-maker/dsh-usage-stats)，保留 MIT 版权声明。

## 订阅额度的数据口径

### 1. 官方额度与金额换算

`GET https://opencode.ai/zen/go/v1/usage`（Bearer key）返回：

```json
{
  "usage": {
    "rolling": { "status": "ok", "percent": 26, "resetsAt": "2026-12-17T11:30:48.000Z" },
    "weekly":  { "status": "ok", "percent": 40, "resetsAt": "2026-12-21T00:00:00.000Z" },
    "monthly": { "status": "ok", "percent": 20, "resetsAt": "2027-01-15T01:12:54.000Z" }
  }
}
```

- 这是 **workspace 账号级的总额度消耗**，百分比是 0–100 的整数，不区分成员、服务账号、
  设备或客户端。
- 它没有按天数据，也没有直接的 token / 美元字段。程序从公开模型目录
  `GET https://opencode.ai/inference/go/v1/models` 读取 `deepseek-v4.1-flash` 的
  `go.monthly_usage`（2026-12-17 实测：Go = `$100` / Go Plus = `$200` / Go Teams = `$105`），
  按官方规则换算窗口额度：5 小时 = 20%，本周 = 50%，本月 = 100%。
- 官方窗口估算美元 = `窗口额度 × 官方整数百分比 ÷ 100`。
  整数百分比会带来取整误差，所以面板上的金额带 `≈`。
- 套餐默认按 `go`；如果账号是 Go Plus / Go Teams，在账号配置里写 `plan`；官方额度调整后
  可用 `monthlyAllowanceUsd` 覆盖。模型目录不可用时回退到 `$100`。
- 旧的 `$12 / $30 / $60` 预算已经过时，而且之前把「账号级官方总量」当成只含本机，
  才会出现本机金额与官方百分比对不上的错觉。现在按共享账号的总量拆分。

### 2. 我（今日导出 / 窗口会话日志）

`src/spend.js` 扫描 `~/.dsh/sessions/**/session*.jsonl.zstd`（含约定的备用实例
`~/.dsh-rescue/home/sessions`），一次扫描算出每个账号的：

- 今天（本地时区自然日）—— 没有导出权限时的「我 · 今天」回退值；
- 今天（UTC 日）—— 仅在拿不到 key 身份、需要按整个 workspace 差额兜底时使用；
- rolling 5 小时 / 本周 / 本月 —— 起点分别用该账号官方 `resetsAt` 反推，
  与官方窗口对齐（rolling 恰好是 `resetsAt − 5h`，不是简单 `now − 5h`）。

**日志格式**：当前 DSH 写 `session.v4.jsonl.zstd`；历史版本有 v3 和更早格式。
同一会话目录里只读版本号最高的一个文件，避免重复累计。v4 与 v3 的用量都在
`assistant/message` 的 `data.usage`，路由取自 `data.message.source.provider`；
更老格式读取 `request/header` + `assistant/chunk`。

token 字段：`inputTokens`（未命中缓存的输入）、`outputTokens`、`cacheReadTokens`。
按 `deepseek-v4.1-flash` 官方单价（USD / 1M tokens）：

| 时段 | 输入 | 输出 | 缓存读 |
|---|---:|---:|---:|
| 低谷 Off-Peak | 0.15 | 0.60 | 0.003 |
| 高峰 Peak | 0.30 | 1.20 | 0.006 |

高峰为 UTC 周一至周五 01:00–04:00、06:00–10:00，其余（含周末）低谷。
金额是官方价目表估算，不等于 Console 账单；只含本机 DSH 日志中该路由的请求。
会话日志攒批落盘，通常会比官方导出晚几十秒到几分钟，所以**今日有导出时不用会话估算做减法**。

### 3. 其他人

**官方窗口（5 小时 / 本周 / 本月）**：

```
其他人估算 = max(0, 官方总额度估算 − 同时刻同窗口的本机我金额)
```

- 官方整数百分比取整、日志攒批落盘和导出延迟都会带来小误差；允许小数为估算，
  面板不保证「本机 + 其他人 = 精确账单」。
- 若本机估算已超过官方取整后的总额，`其他人`夹到 `$0`，不会显示负数。

**今日（优先用官方导出）**：

`GET https://opencode.ai/console/api/v2/usage/export?range=7d`（Bearer key，
需要 key 有 `Usage › Read` 权限）返回按 UTC 日、成员/服务账号、模型的一个 CSV，
每行带请求数、input/output/cache token 与 `cost_usd`。

- 先用 `GET https://opencode.ai/console/api/v2/me` 识别当前 key 对应的服务账号/成员；
- 整个 workspace 的导出行按账号分组：
  - 当前 key 自己的服务账号/成员组 → **我 · 今天**（金额、token、请求数都用导出值）；
  - 同 workspace 其他服务账号/成员组 → **其他人 · 今天**（全部导出值相加）；
- 今日三行（我 / 其他人 / 后台合计）都按**后台的 UTC 日**（例如北京时间 00:00–08:00
  的日期边界与本地不同），因此 `我 + 其他人 = 后台今日合计`。
- **v0.5.1 修正**：v0.5.0 曾用「自己的导出组 − 本机会话估算」来算今日，会话日志晚落盘
  几十秒时，约 $0.1 的差额会被错误算进「其他人」并让「我」偏少。现在今日直接用
  导出组，两边都对得上后台，不再用日志差额污染今日。（约 $0.1 的差额来自日志少了几条
  尚未落盘的请求：例如 2026-12-17 实测导出 954 次 / $4.48，本机日志当时 951 次 / $4.37。）
- 导出来源不返回成员姓名/邮箱/原始行给浏览器，只返回聚合后的金额与 token 数字。
- 若 key 只有 `models:read`/`models:request`（例如受限的账号 key），导出接口会 403
  `missing_scope`。此时「今日其他人」显示 `—` 并提示去 Console → Settings → API keys
  给该 key 打开 Usage 读取权限；打开后下一次刷新（或重启）自动有今日拆分。
- 导出只统计 `provider` 为 `opencode-go*` 且模型为 `deepseek-v4.1-flash` 的行；目前两个账号都只使用该模型。

## 端点

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/__dsh-quota/state` | 缓存快照（60 秒 TTL） |
| POST | `/__dsh-quota/refresh` | 强制刷新（重新读官方接口并重扫会话日志） |
| GET | `/__dsh-quota/usage-summary` | 本机使用统计（30 秒 TTL，仅允许本机请求） |

## 安全边界

- API key 只在宿主进程解析（优先 `ctx.credentials`，退回环境变量），不进入任何响应、
  日志或浏览器代码。
- 浏览器只访问本机同源端点 `/__dsh-quota/*`，不直连第三方域名。
- 自定义路由先走 `connection.requestRejection(req)` 信任栅栏。
- 上游失败只返回粗粒度状态（`no-credential` / `unauthorized` / `timeout` / `unreachable` /
  `upstream-error` / `bad-payload` / `missing-scope`），不回显原始响应正文。
- 上游 CSV 在宿主内解析聚合，原始导出行（含其他成员姓名/邮箱）不发送给客户端。

## 本机统计的边界与已知事项

- **今日有导出时**：`我` 是整个当前 key 服务账号的当日导出值，所以同一个 key 在另一台电脑、
  另一个客户端上的用量也归到「我」；同 workspace 的其他成员/服务账号才算「其他人」。
- **官方窗口（5 小时 / 本周 / 本月）与没有导出的账号**：本机只含 DSH 的会话日志；
  其他电脑、OpenCode CLI/TUI、其他设备等产生的流量由「官方总量 − 本机我」估算到「其他人」。
- 本机金额是估算，不是账单；官方调价后需同步 `src/spend.js` 的 `RATES` 或在模型目录
  正常时以面板官方总额为准。当前 RATES 与 2026-12-17 的模型目录一致。
- 官方 `/usage` 百分比只有整数；金额估算取整误差最大约为窗口额度的 1%。
- 如果同一个 workspace 里有多个服务账号（例如 `我的` key 和同 workspace 下别人的 key），
  `/usage` 百分比和导出总计都是整个 workspace；面板按当前 key 的身份区分「我的 key 那组」
  和「其他组」。同 workspace 其他成员/服务账号的用量都算「其他人」。
- 今日拆分依赖后台导出权限；没有权限的账号只能看窗口估算。
- 日志仍在写入时会滞后几十秒到几分钟；今日有导出时不影响金额拆分，窗口估算仍可能有小差距。

## 安装 / 更新

需要 DSH `^0.3.0-rc.3` 和 Node `>=22.19`。若已安装独立的 `dsh-usage-stats`，先在插件管理中停用它，随后启用新版 `dsh-quota`，避免两个插件注册同一个侧栏入口。

```bash
dsh plugin --profile web add github:leai9572000/dsh-quota
```

装完后确认 `~/.dsh/profiles/<profile>/package.json` 的 `dsh.profile.bundles` 包含
`dsh-quota`，然后重启 DSH（宿主模块不会热重载；客户端代码刷新页面才会更新）。

本机开发时如果 profile 的 `node_modules/dsh-quota` 是包拷贝，需要同步新源码；若改成指向
`~/.dsh/plugins/dsh-quota/src` 的软链，则改源码后重启即可。
