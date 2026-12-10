# DSH 考官插件

在考官 profile 中启用 `@local/dsh-plugin-exam`。用 `exam_connect` 建立具名连接，考生可以是 DSH 或 NextAgent。DSH 考生用 `kind: "local-dsh-port"` 按端口连接本机部署，或用 `kind: "dsh"` 和 `url` 直接连接；NextAgent 考生用 `kind: "nextagent"` 和 `url` 连接，可选 `agentId`。

```js
exam_connect({ ic: { kind: "local-dsh-port", port: 10924 } })
exam_create_sessions({ s1: { connection: "ic" }, s2: { connection: "ic", ws_rpath: "shared" } })
```

```js
exam_connect({ na: { kind: "nextagent", url: "http://127.0.0.1:55937/dataseer" } })
exam_create_sessions({ n1: { connection: "na" } })
```

同一个考官会话可以同时接入两类考生，`exam_enqueue_tasks`、`exam_decide` 与 `exam_report` 对它们的用法相同。回执的 `driver` 标明考生框架。NextAgent 连接不接受 `workspace_dir`，会话也不指定工作区：工作区由考生侧 Agent 的隔离模式决定，稿件配置须在部署考生时放在其工作区根。本期只支持 `channel.auth.mode: none` 的 NextAgent 实例。

NextAgent 待办按下列规则映射到考官侧：澄清表单的问题按顺序编号为 `q0`、`q1`，回答时若文本与某个选项标签一致则回投该选项，否则按自由文本回投；`AUTHORIZATION` 与 `CONFIRMATION` 作为审批待办，`HUMAN_HANDOFF` 同样呈现为审批并注明需人工处理。

NextAgent 事件流断线后，考官以最近的持久化时间线事件为游标续读。请求摘要中的活动待办用于恢复澄清表单和审批，同一待办按 ID 合并。

每个具名考生独立归并事件。请求摘要按发起时的轮次和待办版本采纳；人工答复按本轮的待办 ID 与提交操作确认。其他待办的变化不会作废已提交的答复。澄清的选项映射与当前待办一起保存。

本机端口连接从伞仓的 `.deploy/<port>/dsh/token` 读取登录 URL，`workspace_dir` 默认为 `.deploy/<port>/exam_ws`。直接 URL 连接默认使用考官工作区下的 `.exam-ws`，`ws_rpath` 默认为会话名。同机的回环连接会创建工作区目录。跨机器连接时，路径须在目标机器上可用。会话名在当前考官会话内唯一。创建成功后，插件用该名称设置 DSH 会话标题。若标题设置失败，创建回执仍包含会话 ID，并通过 `title_error` 报告原因。

`exam_list_managed_sessions({})` 列出会话、所属连接、工作区和关注状态。

用 `exam_attach_sessions({ s1: { connection: "ic", session_id: "已有 DSH 会话 ID" } })` 接入会话。用 `Follow` 主动关注已有会话。

## 按任务清单推进

```js
exam_create_sessions({ s1: { connection: "ic" } })
exam_enqueue_tasks({
  s1: [
    { name: "_OPENING", path: "exam/开场白.md" },
    { name: "C2-001", path: "exam/questions/C2/C2-001.md" }
  ]
})
exam_decide({ items: { s1: { kind: "Advance" } } })
```

1. 创建或接入会话成功后即可入队，作答期间也能追加到队尾，当前问继续作答。每项对应一个文件，`path` 相对于考官工作区。`name` 可以重复，每次追加都会生成独立的队列条目。`_OPENING` 在任意位置都合法，通常放在首位，文件全文作为一问。
2. 入队成功返回 `sessions`，每项含具名会话的 `session_name` 和本次新增任务数 `queued`。会话名、文件路径或正文无效时返回带原因的工具错误（例如文件不存在会报告该路径的读取错误）。整批文件解析成功后才开始追加。追加阶段若某会话报错，工具调用报错，已经追加的会话可以保留新增任务。
3. 入队只追加任务。首次 `Advance` 派发第一项。上例先派发开场白，再收到开场白的 `Completed` 后调用 `Advance` 派发 C2-001。任务内 `## 任务` 是第 0 问，`## 追问 1` 是第 1 问，依次类推。
4. 查看本轮回执 `decisions` 中的 `progress`。值为 `dispatched` 时已派发并返回新问的上下文，值为 `finished` 时队列已耗尽且会话自动取消关注。收卷后可再次入队。直接用 `Advance` 派发新增任务并自动恢复关注，无需先调用 `Follow`。

### 待办清单

| 字段 | 含义 |
| --- | --- |
| `session_name` | 具名会话名，用作 `exam_decide.items` 的键 |
| `item_id` | 待办 ID，用来定位本次决定 |
| `kind` | `Completed` 带 `reply`，`Clarification` 带 `questions`，`Approval` 带 `toolName` 和 `reason` |
| `context` | `task_id` 取入队时的 `name`，`question_number` 从 0 开始，`question_count` 包含首问，`task_index` 是从 0 开始的队列位置，用于区分同名任务。未绑定队列任务的会话待办可为 `null` |

按 `pending` 数组处理待办。同一会话如有澄清或审批待办，先处理这些待办，插件随后才呈现完成待办。已有待办会立即返回，进入等待后新到的待办按 400 毫秒安静期批量收集，最长 1.2 秒。

### 决策写法

- `exam_decide.items` 以具名会话为键，每个会话传一个决定。省略 `items` 表示等待。`timeout` 的单位是秒，范围 0–300，默认 300，填 0 时检查当前待办并立即返回。
- `Advance` 只传 `kind`。首轮直接派发，后续由插件消费当前完成待办。作答中或有澄清、审批待办时拒绝推进。同一完成待办只能被消费一次。下一轮也完成后再调用会消费新的完成待办。若上一次派发的确认丢失，插件复用原请求 ID 确认该次派发。
- `AnswerClarificationRequest.items` 每项使用 `item_id` 与按问题 ID 填写的 `answers`。普通澄清省略 `advance` 或传 `false`，可以只回复部分待办，剩余待办会立即返回。当前文件还有追问时，可回答全部澄清并附 `advance: true`。C1–C5 都是单问文件，收到完成待办后调用 `Advance`。
- `Approve` 使用审批待办的 `item_id`，`decision` 填 `Allow` 或 `Reject`，大小写须与示例一致。
- `Follow` 与 `Unfollow` 分别开始和取消关注。

任务清单及进度保存在考官会话的内存中。

临时跑一道题时，入队一个任务文件即可。临时追加的问题也用任务文件入队，按队列顺序派发。手动模式已移除，当前 schema 的决策为 `Advance`、`AnswerClarificationRequest`、`Approve`、`Follow` 和 `Unfollow`。

插件未设单次入队条数上限。C1 的 100 题和 C1–C5 的 240 题都可以一次提交，240 题已通过本地模拟入队。多会话成功回执示例

```json
{"sessions":[{"session_name":"c1","queued":100},{"session_name":"c2","queued":30}]}
```

### 考官循环

1. 创建各卷的具名会话，一次入队各自的文件。需要开场白时把 `_OPENING` 放首位。
2. 在同一次 `exam_decide` 中，对每个会话提交 `Advance`。
3. 检查回执中的整个 `pending`，尽可能在一次 `exam_decide` 调用中提交所有本轮可处理的待办。按会话把 `Completed` 转成 `Advance`，把多条澄清合成一个 `AnswerClarificationRequest`，审批用 `Approve`。同一会话本轮只提交一个决定。C1–C5 没有追问段，澄清时省略 `advance`。
4. 检查 `decisions`。如有失败，按会话检查错误与当前待办再重试。某会话的 `progress` 为 `finished` 时标记收卷。全部收卷前如暂时没有待办，调用 `exam_decide({})` 等待。

## 统计配置与考官报告

创建考生前，用 `exam_configure({path: "profiles/exam.json"})` 加载考官工作区内的 JSON。配置在当前考官会话中使用。缺省时使用 DSH 默认 preset 和单一「作答」阶段。

- `version` 为 1，`agentPreset` 可选
- `reportDir` 指定报告目录。相对路径以考官工作区为基准，缺省为考官工作区
- `stages` 按顺序定义阶段。首阶段从作答开始，后续阶段用 `start.tools` 匹配工具，可用 `pathSuffix` 限定文件后缀，或用 `resultPrefix` 匹配成功回执
- `failurePrefixes` 可为指定工具补充失败文本前缀
- `scoring` 可配置最终错误分 `incorrect`、多项异常加分 `bonus` 和加分上限 `cap`。每条 `rules` 按工具调用 `calls`、工具失败 `failures` 或相对本轮平均净耗时 `durationRatio` 匹配 `bands`。每个分档使用 `gte` 或 `gt` 和 `points`

收卷后用 `exam_report({})` 在报告目录生成 `exam-YYYYmmdd-HHMMSS.md`。时间戳取首次生成时的服务器本地时间，同一考官会话再次生成会覆盖同名报告。报告按题目 frontmatter 的 `type` 汇总，并逐问列出阶段净耗时和工具调用次数。带 `advance: true` 的澄清以工具调用结束上一问，以澄清回执开始下一问。开场白免计。

可用 `assessments` 批量传入判定。每条提供 `session`、`task_index`、`question_number`、`verdict`，以及可选的 `reason`。`verdict` 取 `correct`、`incorrect` 或 `incomplete`。缺少判定的问显示为「待评」，并按过程指标计算重点分。可用 `sessions` 限定报告范围，耗时均值按所选会话计算。重评时再次调用即可更新报告。
