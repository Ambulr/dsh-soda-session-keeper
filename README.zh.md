# 会话看护

一个 DeepSeek Harness 插件，管两件事：

- **唤醒**：某个会话开着、并且空闲够久时，用 `agent.followup()` 把它唤醒一次，由模型自己决定要不要说话、要不要继续做事；
- **看护**：会话开工时查记忆文件有没有更新、开场自查体检与市场关注、隔太久没总结就催一句。

[English](README.md) | 中文

## 功能

- **唤醒按会话开关**：工具行按钮控制当前会话；开着的会话在左侧会话列表行尾显示实心小圆点。新会话默认关闭。
- **行为模式**：`只说话` 仅输出文字；`可操作` 允许读取文件、执行命令、修改内容。
- **会话看护（独立总开关，默认关）**：
  - 记忆有更新时点名具体哪几份文件改过；
  - **发消息开头就看到**：回合开始（`turn/start`）那一刻立刻查一遍记忆，结果直接注入到这一轮的第一步 —— 模型开口前就能看到，不用等工具调用；
  - **提醒日志**：每条提醒追加一行 JSONL（时间 / 类型 / 来源 / 文件 / 投递方式），攒够基数再统计调规则；默认 `~/.dsh/dsh-session-keeper-notices.jsonl`，超 2 MB 自动轮转；
  - **自己改的不打扰、别人改的跑不掉**：收工时拍快照 + 对照「写账」区分自己写的（吸收）和别处改的（记下来，下一轮开工报）；空闲期间只是时间戳被碰、内容没变的跳过。写账认不出的写入走「重读确认」兜底；
  - 首次开工只报「过期了该动」的事：体检 / 市场关注，都新鲜就闭嘴；
  - 有对话且距上次总结超过阈值时，提醒去总结。
- **未读提醒**：有还没被取走的提醒时，会话栏行尾亮一个空心环（实心点 = 唤醒开着）。
- **模型工具 `auto_wake_set`**：让模型开关**当前会话**的自动唤醒，只接受 `enabled`，会话 id 从执行上下文自取；用于外部入口（如 QQ 机器人自定义菜单）发一句指令就能开/关。
- **手动触发**：设置页「立即触发一次」不受间隔与每日上限限制，用于验证配置。

## 实现方式

| 部分 | 做法 |
|---|---|
| 轮询 | 一个定时器同时驱动看护与唤醒；看护先跑（状态转移），唤醒判定最后跑 |
| 唤醒 | `ctx.agents.list()` 取实时 agent，判 `status === 'idle'` 且该会话开关开启后调用 `agent.followup(message)` |
| 空闲判定 | 非 idle 时持续刷新「最后活动时间」，转 idle 后该时间停止更新，差值即空闲时长 |
| 提醒投递 | 先存 pending，挂到 `tools/post-execute` 的 `additionalContexts`；一轮结束立即发；`pendingTtlSec` 到了还没被取走就 followup 兜底 |
| 记忆快照 | `{相对路径: mtime}` 的 map，stamp = 文件数 + 所有 mtime 之和；改任何一份都能抓到 |
| 工具行按钮 | 注册在 `conversation.input.left`，从 slot props 读取当前 `sessionId` |
| 会话栏标识 | 注册在 `sidebar.session.row.trailing`：实心点 = 唤醒开着，空心环 = 有未读提醒 |
| 设置面板 | 注册在 `settings.section` 与 `plugins.bundle.config` |
| 数据 | Host 半在 DSH webServer 上挂 `/dsh-session-keeper/state` 与 `/dsh-session-keeper/config`；Client 端共享一份轮询 |

## 安装

```bash
dsh plugin install <本目录>
```

或以 `plugin_manager install_bundle` 安装到当前 profile。

## 配置

配置文件位于 `~/.dsh/dsh-session-keeper.json`（存在 `DSH_HOME` 时使用该目录）。设置页保存的值覆盖 `cordis.patch.yml` 里的基线。

| 键 | 默认 | 说明 |
|---|---|---|
| `sessions` | `{}` | 唤醒的会话开关，`sessionId -> true`；新会话不在其中即为关闭 |
| `mode` | `act` | `talk` = 只说话；`act` = 可操作 |
| `intervalMin` | 30 | 两次自动唤醒之间的最小间隔（分钟） |
| `idleMin` | 10 | 会话需空闲满该时长才会触发（分钟） |
| `maxPerDay` | 8 | 每日唤醒上限，达到后次日零点重置 |
| `tickSec` | 20 | 巡逻间隔（秒），只影响判定精度 |
| `notify` | `false` | 看护总开关（记忆提醒 / 开心自查 / 催总结） |
| `summaryHours` | 12 | 距上次总结超过这么多小时才催 |
| `summaryCooldownMin` | 60 | 两次催促的最小间隔（分钟） |
| `minUserMessages` | 2 | 至少攒这么多轮才值得总结 |
| `auditHours` | 24 | 开场自查：体检超时阈值（小时） |
| `marketHours` | 6 | 开场自查：市场关注超时阈值（小时） |
| `memoryPaths` | `[]` | 空 = `<cwd>/记忆` + `<cwd>/AGENTS.md` |
| `opsDir` | `''` | dsh-restore 目录；空 = 自查卡跳过、总结只给通用提示 |
| `pendingTtlSec` | 30 | 提醒挂工具结果等不到时 followup 兜底（秒） |
| `wake` | `true` | `false` 时提醒只 inject、不 followup |

## 测试

```bash
node test.mjs
```

用假 `ctx` 与假 agent 驱动真实的 `SessionKeeper`，覆盖 62 项：配置默认值、唤醒开关 / 间隔 / 空闲门槛 / 每日上限 / 子代理跳过 / 手动触发 / 模式，看护的 pending 投递、体检卡、记忆点名、自改吸收、忙时外部改、只碰时间戳、开局注入、提醒日志，未读快照，路由与工具、「一个 tick 同时驱动两件事」，以及 `auto_wake_set` 同步两实例并落盘。

## 已知限制

- 仅处理主会话，跳过子代理。
- 不会创建新会话；没有已开启的会话时不会唤醒。
- 每次唤醒均为一次完整模型请求（携带该会话历史），间隔不宜过小。
- 「今日已触发次数」与空闲起点保存在内存中，DSH 重启后重新计算。
- 唤醒消息在会话中以用户角色消息呈现，来源标记为 `proactive`；看护提醒来源标记为 `session-keeper`。
- `opsDir` 没配时不读 `dsh-restore` 的体检 / 市场文件，也不给写死的总结命令 —— 发布版不猜任何私有路径。

## 从哪来

由 [dsh-soda-auto-wake](https://github.com/Ambulr/dsh-soda-auto-wake) 1.1.0 与 `dsh-soda-session-caretaker` 0.5.0 合并而来。两个旧项目已归档、不再维护，功能都在这里继续。

## 作者其他项目

- [dsh-soda-todo-nag](https://github.com/Ambulr/dsh-soda-todo-nag) — todo 列表纪律守卫
- [dsh-soda-price-radar](https://github.com/Ambulr/dsh-soda-price-radar) — 多平台购物比价
- [dsh-soda-download-radar](https://github.com/Ambulr/dsh-soda-download-radar) — DSH 下载雷达
- [dsh-soda-market-radar](https://github.com/Ambulr/dsh-soda-market-radar) — GitHub / 市场变化监视
- [dsh-soda-restore](https://github.com/Ambulr/dsh-soda-restore) — 记忆体检 / 会话归档
- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) — 记忆框架模板
- [soda-persona-seed](https://github.com/Ambulr/soda-persona-seed) — 人格骨架模板

## 许可

MIT


## 选配：digest（非主根会话抓包，默认关，2.4.0）

`config.digest = { enabled: false, afterHours: 12, mainWorkspace: "D:\\work", excludeCwds: [] }`。开启后只做两件事：① 在 `session/event` 上抓「cwd ≠ 主工作区且非 subagent」会话每轮结束时的 user 文本 + assistant 最终可见文本，append 到 `~/.dsh/session-digest/spool/<sessionId>.jsonl`；② 每天第一次见到任意 `turn/start` 时扫一遍 spool：距上次有效总结 ≥ `afterHours` 且有更新的回合 → 写进 `~/.dsh/session-digest/digest-queue.json` 待摘要 worker 消费。纯本机文件、零模型调用、**不发任何 QQ 消息**。默认关；不写死本机路径。
- 2.5.1：摘要 worker 不抓也不入队 —— 自动读 `~/.dsh/session-digest/config.json` 的 `cwd`（digest 插件给 worker 用的目录），另外可用 `digest.excludeCwds` 显式列要排除的 cwd；`scanQueue` 也会按 spool 记录的 cwd 跳过历史残留的 worker spool。免得 worker 自己被当成待摘要会话再生一层 worker。

## 可选搭配（都是单装可用的 dsh-soda 家族）

- [dsh-soda-restore](https://github.com/Ambulr/dsh-soda-restore)：自检 / 归档 / 会话总结命名 / 版本对账 / 收尾（wrap-up）；digest 入队的摘要可交给它的 `session-summary` 口径消费。
- [dsh-soda-market-radar](https://github.com/Ambulr/dsh-soda-market-radar)：盯 GitHub 市场 PR/CI/评论，有变化唤醒空闲会话。
- [dsh-soda-github-upload](https://github.com/Ambulr/dsh-soda-github-upload)：插件 / skill 一键发布到 GitHub。
- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed)：记忆框架脱敏版。


## 选配：QQ 公开根自动封存（默认关，2.5.0）

`config.qqArchive = { enabled:false, afterHours:72, archiveDir:"", liveRoot:"", whitelist:[], indexScript:"" }`。开启后插件每 10 分钟看一次（节流 1 小时）：扫 QQ 公开活会话根里满 `afterHours`、SUMMARY 有效（手写或带 `autoSource` 的自动稿）、不在 `whitelist`、且当前没有活 agent 持有的会话，`rename` 进 `<archiveDir>/<原根名>/`；空占位/没写的不搬。若给了 `indexScript` 且搬了东西，会跑 `node <indexScript> index` 重建归档索引。默认关；不写死本机路径、不发 QQ。
