---
name: ht-session-timeline-review
description: 'Use when reconstructing what happened across several past sessions over a period — retrospectives, handovers, incident reviews, or "why did I get angry that day". Dispatches a fresh subagent with no inherited context to investigate DeepSeek Harness session history through the session_archive tool, then verifies its anchors. Ships with the dsh-ht-session-archive plugin.'
---

# 会话时间线回溯

跨多个历史会话重建一条时间线，并判断"从正常到失控之间发生了什么"。

## 何时用

- "我这两天/这周发生了什么"、"我当时为什么那么生气"
- 交接：接手一段没有记忆的工作，先弄清它怎么一步步变成现在这样
- 复盘事故、追溯某个决定从哪一轮开始跑偏
- 需要跨会话的一条时间线（单个会话的细节不需要）

不适用：查单个会话的细节，直接用 `session_archive` 的 `read` / `outline`。

前提：本机装了 `dsh-ht-session-archive` 插件（工具 `session_archive`）。这个 skill 随插件一起提供，在任何工作区都可用。

## 为什么派子 agent，而不是自己查

主 agent 的上下文里已经有当前任务、代码、用户偏好。这些会污染对历史的判断——不自觉地用现在的理解解释过去，把"我猜他当时想的是"当成事实。

而且取证要读几十个会话、几百条消息，会把主上下文撑爆，后面的推理质量就下降了。

一个全新上下文的子 agent 只拿到"问题 + 工具 + 纪律"，它必须自己撞出线索。**它撞出来的东西比带着偏见找出来的更接近原始事实。**

用 `subagent`，**不要用** `subagent_fork`：fork 会继承当前对话，等于让它抄答案。

## 步骤

### 1. 先自己圈范围

```
session_archive { action: "list", createdSince: "YYYY-MM-DD", createdUntil: "YYYY-MM-DD", limit: 60 }
```

看会话数量、标题、时间分布、workspace 分布。把摘要写进子 agent 的 prompt，省它几次调用。

范围宽到读不完时，先缩到最可能的 workspace 或主题再派。

### 2. 派子 agent

prompt 必须**完全自包含**（子 agent 看不到这段对话）。用下面模板。

### 3. 复核它的结论

- 抽查最关键的三条 `[会话id:seq]`，用 `read { session, fromSeq, toSeq }` 回原文
- 检查它有没有把 assistant 的**转述**当成用户原话
- 没有锚点的判断，一律当作未验证

### 4. 交付

四段结构：时间线 / 转折点 / 根本原因 / 未查证。不要直接粘贴子 agent 的全文——你手里有原文，比它对细节更准。

## prompt 模板

把 `【...】` 换成实际内容后整段发出：

    你在一台 Windows 机器上工作，这台机器运行 DeepSeek Harness（DSH），有一个工具 `session_archive`，可以只读地查询本机全部历史会话。

    你的任务：独立重建一段真实发生过的事情，不要预设结论。

    ## 背景
    【用户原话，或你对问题的描述】

    时间范围：【YYYY-MM-DD 到 YYYY-MM-DD】。已知可能的 workspace：【路径，可省略】。

    我不知道具体是哪件事、哪个会话、为什么。你需要自己查出来。

    ## 要回答的问题
    1. 完整时间线，精确到分钟：每个关键节点是谁说了/做了什么
    2. 转折点：从哪一刻开始从正常对话变成不满，那一刻之前发生了什么
    3. 根本原因：技术上的实质问题是什么（用户的指责是否成立）
    4. 未查证的部分：你没能确认的东西，明确列出来

    ## 证据纪律
    - 每条结论后面标注证据位置，格式 `[会话id:seq]`。seq 是 read 输出里的方括号数字
    - 查不到就写进"未查证"，绝对不要猜。编一条假证据比少写一条结论更糟
    - 引用用户原话时保持原文，包括不雅用词，不要改写或美化

    ## 工具用法
    - `find`：按内容搜索。query 空格分词且每个词都必须命中；中文按字重叠打分。`roles: "user"` 只搜用户原话，能排除助手的转述
    - `list`：列会话。`createdSince`/`createdUntil` 按创建时间，`since`/`until` 按最后活跃时间，`workspace` 过滤目录
    - `timeline`：把一段范围内多个会话合并成一条带锚点的时间线，最适合先看全局骨架
    - `outline`：一个会话的轮次骨架，每行一轮带时间范围和工具统计，超预算会给 `fromTurn` 续读提示
    - `read`：读正文。`session` 可传完整 id、唯一前缀或标题子串；`fromSeq`/`toSeq` 或 `fromTurn`/`toTurn`，`maxChars` 限制长度

    ## 有效路径（不强制）
    1. 先 `timeline` 或 `list createdSince` 圈出范围，看骨架
    2. 用户的激烈表达在历史里可搜索——找到它们，`roles:"user"` 排除助手转述
    3. 找到发火点后往前追：那一刻之前用户经历了什么，是不是多个会话串成一条线
    4. 注意跨天会话：有的会话创建于更早日期，最后一条消息是这两天发的（用 `since` 而不是 `createdSince` 才圈得到）
    5. 区分一手与二手：如果某个会话是"让 agent 复盘之前发生了什么"，它是二手叙述，必须回原会话取原话

    ## 预算
    最多 【30】 次工具调用，最多读 【15】 个会话。不要读 role 为 `tool` 的工具输出正文（一次 PowerShell 输出几千字，性价比极低），只看 user 和 assistant 正文。

    ## 输出格式
    ## 时间线
    2026-11-28 13:37  [会话id:seq] 谁 做了什么

    ## 转折点
    （从哪一刻开始、之前发生了什么、触发它的是什么）

    ## 根本原因
    （技术实质，附证据）

    ## 未查证
    （明确列出你没能确认的东西）

    ## 调查路径
    （你实际走过的步骤，包括走错的弯）

    最后一段"调查路径"很重要：我要看到你是怎么一步步决定下一步查什么的。

## 纪律（写 prompt 时必须带上）

| 纪律 | 为什么 |
|---|---|
| 每条结论带 `[会话id:seq]` | 没有锚点的叙述无法验证，等于把编造和事实混在一起 |
| 允许写"未查证" | 逼它必须给结论，它就编；给出口才诚实 |
| 预算上限 | 无限探索会烧几分钟和大量 token |
| 保留脏话原文 | 改写成"用户表达了不满"会丢失强度，而那正是要重建的东西 |
| 要求"调查路径" | 随机探索可以，但必须留脚印 |

## 陷阱

1. **assistant 会引用用户原话。** `find "好的"` 默认同时搜 user 和 assistant，实测同一次查询 user 17 条、assistant 7 条。要确认"用户真的这么说了"，用 `roles: "user"`。助手侧命中常常是复盘文本里的引用，看起来非常像一手证据。

2. **跨天会话。** 有的会话创建于十天前，最后一条消息是今天。按 `createdSince` 根本圈不到，要用 `since`（按最后活跃）或直接按内容搜。

3. **二手复盘的时间会偏。** 实测同一句话在复盘会话里记作 `00:03`，一手会话是 `23:59`。一律回一手取时间。

4. **"end of the requested range" 不代表会话结束。** `read` 传了 `toSeq` 时输出会在范围边界停下，那后面可能还有上百个事件。要判断"对方有没有回应"，别传 `toSeq`。

5. **文件的 mtime 会变。** `list` 的 `since`/`until` 按最后活跃过滤，老会话被碰过就显示成"最近"。按创建时间要用 `createdSince`/`createdUntil`。

6. **`timeline` 有会话上限。** 默认读 40 个会话，超出的会明说"未读"。看到那句提示就说明时间线不完整，要缩范围或加大 `maxSessions`。

## 交付前自检

- [ ] 时间线里每个关键节点都有 `[会话id:seq]`
- [ ] 至少三条最关键的证据回原文核对过
- [ ] 区分了"用户原话"和"助手转述"
- [ ] 明确列出了未查证项（一条都没有，大概率是查得太浅）
- [ ] 没有把自己的推断写成事实
