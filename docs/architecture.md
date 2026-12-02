# 架构

> 面向维护者。用户文档见 [README](../README.md)。English: [architecture.en.md](architecture.en.md)

给任何要改动本插件的人看的内部笔记：每个模块负责什么、数据到底从哪来、以及哪些不变量在重构时必须活下来。

## 模块地图

```
index.js               插件入口：name、inject、apply
src/tool.js            session_archive：schema、描述、action 分发
src/tool-config.js     session_archive_config：设置工具
src/settings.js        持久化配置的运行时视图
src/local-config.js    本插件自己持有的 config.json 文档
src/session-index.js   派生出来的 SQLite FTS5 索引
src/cjk.js             索引用的 CJK bigram 匹配
src/constants.js       各类上限与缓存边界
src/store.js           会话列举、事件读取、列表/事件缓存、索引预热
src/extract.js         事件日志 → 对话条目与轮次表
src/resolve.js         `session` 参数 → 解析出的会话
src/render.js          read / outline / export 的渲染器
src/matcher.js         find 的查询匹配与片段
src/format.js          单行会话描述
src/paths.js           工作区过滤、调用方 cwd、导出路径
src/time.js            since / until 解析
src/util.js            格式化、裁剪、小型数值工具
src/skill-provider.js  把随包 skill 注册进 harness 注册表
src/actions/           browse.js、find.js、read.js、export.js、timeline.js
```

## 数据从哪来

本插件里没有任何一处自己去打开 `~/.dsh/sessions`。会话通过 `ctx.sessionPersistence` 列举与读取，标题在该服务被挂载时通过 `ctx.sessionProjectionCache` 获取。两者都是 Harness 的服务，因此存储格式的变化（新的 jsonl 版本、不同的分帧方式）传不到这份代码里。

`store.js` 位于这些服务与 action 之间：

- `loadSessions` 为每个会话构建一条条目，并把列表按短 TTL 缓存。每条都带 `createdAt`（来自 header）与 `updatedAt`（日志文件的修改时间，不早于 `createdAt`）。
- `readSessionEvents` 读取并缓存单个会话的事件数组。
- `warmIndex` 在后台启动一次索引构建，并且**不**把它绑定到调用方的 abort signal——这样一次慢构建能活过触发它的那次调用。

## 两条时间轴

`createdAt` 与 `updatedAt` 回答的是不同的问题，不能混为一谈：

| 轴 | 字段 | 参数 | 回答的问题 |
|---|---|---|---|
| 创建 | header 的 `createdAt` | `createdSince` / `createdUntil` | 「这周开了哪些会话」 |
| 活跃 | 日志文件的 `mtime` | `since` / `until` | 「这周动过哪些会话」 |

`updatedAt` 是近似值，带一个已知的失效模式：一次批量元数据写入（会话结束标记、标题刷新）会把 mtime 往前推，而期间并没有发生任何对话。它仍然是正确的字段——在 645 个日志上实测，其中 644 个与最后一次真实事件相差不超过一分钟——但调用方不能假设「在这个窗口内活跃」等于「在这个窗口内有一轮对话」。`timeline` 对此显式处理，而不是悄悄略过。

## `timeline` 如何挑选与裁剪

这是本插件里最微妙的代码。操作顺序：

1. **圈范围。** 先按 `workspace` 过滤，再按 `createdSince`/`createdUntil` 过滤。这两项是创建轴上的半开区间检查，行为与 `list` 完全一致。
2. **时间窗重叠。** 给了 `since`/`until` 时，只有**区间**与窗口重叠的会话才会留下：`updatedAt >= since` **且** `createdAt <= until`。只看 `updatedAt` 会丢掉一个 14:21→18:44 一直在跑的会话，而调用方问的正是 14:44。
3. **裁剪。** 给了窗口时按 `updatedAt` 升序排序（这样时间线从窗口开始的地方开始，而不是从会话创建的地方开始），否则按 `createdAt` 升序。保留前 `maxSessions` 个，并报告有多少被留下——绝不静默截断。
4. **加载与抽取。** 会话以 `SCAN_CONCURRENCY` 为并发上限读取，再由 `extract.js` 转成条目与轮次。
5. **逐会话把关。** 一轮只有在时间戳落在窗口内**并且**它带有文本或步骤时才留下。如果给了窗口而没有任何一轮能留下，整个会话节点被丢掉：一个下面不挂任何行的标题什么都解释不了。
6. **锚点。** 会话表头打印的是真正活下来的第一轮，所以一个几周前创建、但在窗口内被继续的会话，会盖在它发生在窗口内的那个时刻上。
7. **输出。** 会话节点与轮次节点合并后按时间排序，会话节点紧挨在它第一轮之前。输出到 `maxEvents` / `maxChars` 停止，并说明省略了多少行。

由此得到两条不变量，两条都有测试覆盖：

- 任何会话表头都不得携带落在请求窗口之外的时间戳；
- 因为「活跃时间 / 轮次」不匹配而出现的零轮结果必须自我解释，而不是打印一条空时间线。

## 全文索引

`session-index.js` 拥有一个与插件配置相邻的 SQLite 数据库：

- `raw` 存原始事件文本，`indexed` 存逐会话的修订号，所以增量同步只会重读修订号变过的会话
- FTS5 表使用 `unicode61`；CJK 文本在入库前由 `cjk.js` 展开成重叠 bigram，因为分词器切不开中文
- 角色过滤发生在 SQL 里：`role IN (…)` 加上 `role LIKE 'tool:%'` 用于工具输出
- 对账由单条 promise 链串行化，所以两个并发搜索不会把同一个修订号建两遍

索引永远是可选的。每条读取路径都先查 `indexStatus`，索引缺失、正在构建、不可读或回答不了（正则查询、未索引的工具输出）时回落到扫描日志。结果头部写明是哪条路径回答的，所以一个慢答案是可归因的。

## 渲染不变量

- **`export` 从不覆盖。** 生成的名称会重新编号（`-2`、`-3`）；显式指定的名称若已存在，则以 `flag: 'wx'` 拒绝。
- **`read` 区分「被截断」与「已读完」。** 当 `toSeq`/`toTurn` 限定了输出，尾部写 `end of the requested range … later entries exist`；只有真正的结尾才打印 `end of session`。把两者混为一谈，会对「用户接下来做了什么」给出自信而错误的结论。
- **`roles` 是一个参数。** 它解析成 `{user, assistant, tool, reasoning, injected}`，带隐式包含（reasoning 蕴含 assistant，injected 蕴含 user），于是四个旧的布尔开关能合成一个。
- **歧义要报告，不要替用户决定。** 一个 `session` 引用匹配到多个会话时抛错，并带上候选列表。

## 时间

`time.js` 解析三种形式：跨度（`30m`、`12h`、`7d`、`1y`）、类 ISO 日期、类 ISO 时间戳。裸日期是本地零点，作为上界时由 `endOfDay` 扩到 23:59:59.999——按 UTC 解析会让边界悄悄偏移一个机器时区。裸数字会被拒绝并附带提示，而不是交给 `Date.parse`——后者会把 `"4"` 读成 2001-04-01。

## 只读保证

本插件没有任何模块以写方式打开会话文件，也没有任何代码路径调用持久化的写入方法。唯一的写入是本插件自己的 `config.json`、派生索引，以及显式 `export` 产生的文件。
