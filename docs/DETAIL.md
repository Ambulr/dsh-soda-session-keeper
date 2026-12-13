# 会话看护 · 细节

## 机制

DSH 的 `Agent` 接口提供 `followup()`：排队一条下一轮消息并唤醒驱动器。这是官方的「无用户输入也能开始一轮」通道，唤醒基于它。

一个 20 秒的轮询循环同时驱动两件事：

1. **看护**（先跑）：
   - `idle → running`：扫记忆文件，变了就排提醒；顺带判该不该催总结；
   - `running → idle`：把还没被取走的提醒立即投递；
   - 一直 running 但没工具调用：`pendingTtlSec` 到了用 `followup` 兜底。
2. **唤醒**（后跑）：
   - `ctx.agents.list()` 取实时 agent，跳过后台子代理；
   - 该会话开关开启 · 距上次触发满间隔 · 今日次数未达上限 · 处于 `idle` · 空闲时长达标 → `agent.followup()`。

唤醒造成的 `idle → running` 留到下一轮再查记忆，不在同一 tick 里连发两条。

## 界面

- **工具行按钮**：输入框工具行左侧，只控制当前会话。关闭时空心圈 + 灰字，开启时品牌色淡底 + 实心点 + 品牌色加粗字。
- **会话栏标识**：行尾实心小圆点 = 唤醒开着；空心环 = 有未读提醒。两个可以同时出现。
- **设置页 / 插件详情配置卡**：分两节 ——「唤醒」（模式、工具行按钮、间隔、门槛、上限、检查间隔、会话列表）与「会话看护」（总开关、总结间隔、催促冷却、最少轮次、体检阈值、市场阈值）。

## 唤醒消息

写入会话历史，用户同样可见。固定包含三部分：

```
【自动唤醒 · 21:40】会话已空闲 14 分钟，这是今天第 3 次自动唤醒，不是用户发来的提问。
当前允许：读取文件、执行命令、修改内容，也可以仅输出文字。
有想说的就说，有想做的就做；没有需要处理的事，简短说明一句即可，不必凑内容。
```

第二行随「行为模式」变化；`talk` 时改为「当前仅允许输出文字：可以查看，但不要修改任何文件。」

## 看护提醒

- **记忆有更新**：点名最多 5 份文件（新增 / 改动 / 删除），附最新改动时间。
  - **触发时机**：监听 `session/event` 的 `turn/start`，用户发消息、回合一开始就同步查一遍，命中后用 `agent.inject()` 注入到这一轮第一步；轮询 tick 仍作为兜底（`idle → running` 时也查）。
  - **认得出是谁改的**：收工（一轮结束）时拍快照（每份文件 size + sha1），同时盯 write / edit / apply_patch 记「写账」。下一轮开工时：
    - 收工时变化的文件如果在写账里、写完之后没再被动过 → 自己写的，吸收；
    - 否则 → 别处改的，记进 `pendingExternal`，下一轮开工报；
    - 收工后（空闲期间）变化的文件：写账命中 → 自己写的；否则用快照 hash 重读确认——内容没变（只是时间戳被碰）→ 跳过，内容真变了 → 报。
  - 12 小时总结用「上一轮收工时间」当锚：刚收工不久不催，上一轮结束时已经超过阈值才催。
  - **提醒日志**：每发一条提醒追加一行 JSONL 到 `~/.dsh/dsh-session-keeper-notices.jsonl`（`DSH_SESSION_KEEPER_LOG` 可覆盖，测试用），字段 `at / kind / source / deliver / sessionId / files`；只记事实、不判断对错，超 2 MB 轮转成 `.1`。攒够基数后按 kind / source 统计，再决定调哪条规则。
  - 代价：命令里顺手写文件（走 pwsh / 脚本）写账认不出，只能靠快照 hash 判断；如果这时内容确实变了 → 会报，属于「无法证实」的保守选择。
- **开场自查卡**：距上次体检超 `auditHours` 才提体检；市场关注超 `marketHours` 才提。都新鲜就闭嘴。
- **总结催促**：距上次总结超 `summaryHours`、有对话、且过了 `summaryCooldownMin` 才催。配了 `opsDir` 才给现成命令，否则只给通用提示。

提醒先存 pending，挂到下一次工具结果后面（`tools/post-execute` 的 `additionalContexts`）；来源标记 `session-keeper`。

## 配置

在 DSH 内配置：设置 → 会话看护，或插件详情页的配置卡片。保存后立即生效。

| 键 | 默认 | 说明 |
|---|---|---|
| `sessions` | `{}` | 唤醒开关，`sessionId -> true` |
| `mode` | `act` | `talk` / `act` |
| `intervalMin` | 30 | 两次唤醒最小间隔（分钟） |
| `idleMin` | 10 | 空闲门槛（分钟） |
| `maxPerDay` | 8 | 每日唤醒上限 |
| `tickSec` | 20 | 巡逻间隔（秒） |
| `notify` | `false` | 看护总开关 |
| `summaryHours` | 12 | 总结间隔（小时） |
| `summaryCooldownMin` | 60 | 催促冷却（分钟） |
| `minUserMessages` | 2 | 最少轮次 |
| `auditHours` | 24 | 体检阈值（小时） |
| `marketHours` | 6 | 市场阈值（小时） |
| `memoryPaths` | `[]` | 记忆路径；空 = `<cwd>/记忆` + `<cwd>/AGENTS.md` |
| `opsDir` | `''` | dsh-restore 目录；空 = 跳过自查卡与现成命令 |
| `pendingTtlSec` | 30 | 提醒 TTL 兜底（秒） |
| `wake` | `true` | `false` = 提醒只 inject |

配置写入 `~/.dsh/dsh-session-keeper.json`；状态（记忆快照 / 上次总结时间）写入 `~/.dsh/dsh-session-keeper-state.json`。

## 数据接口

- `GET /dsh-session-keeper/state` — 各会话开关与空闲时长、今日次数、下次判定、未读提醒（`unread[sessionId] = true`）
- `GET|POST /dsh-session-keeper/config` —
  - `{ action: 'session', sessionId, value }`
  - `{ action: 'trigger', sessionId? }`
  - `{ action: 'reset' }`
  - `{ patch }`

## 限制

- 仅处理主会话，跳过子代理。
- 不创建新会话；没有已开启的会话时不唤醒。
- 每次唤醒均为一次完整模型请求（携带该会话历史）。
- 今日次数与空闲起点保存在内存中，DSH 重启后重算。
- 唤醒消息以用户角色消息呈现，来源 `proactive`；看护提醒来源 `session-keeper`。
- 会话标题在设置页列表中依赖运行时读取，取不到时回退显示会话 id 前 8 位。
