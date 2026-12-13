<div align="center">

# dsh-ht-session-archive

[![npm](https://img.shields.io/npm/v/@huantian%2Fdsh-ht-session-archive?logo=npm&label=npm)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)
[![downloads](https://img.shields.io/npm/dm/@huantian%2Fdsh-ht-session-archive?label=downloads)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)
[![license](https://img.shields.io/npm/l/@huantian%2Fdsh-ht-session-archive)](LICENSE)
[![release](https://img.shields.io/github/v/release/HuanTian3365/dsh-ht-session-archive?label=release)](https://github.com/HuanTian3365/dsh-ht-session-archive/releases)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4B32C3)
[![node](https://img.shields.io/node/v/@huantian%2Fdsh-ht-session-archive)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)

给 DSH agent 一套**只读**工具，用来在这台机器上检索、阅读、概要和导出历史会话——跨工作区、跨项目、跨几周前的那次对话。

[English](README.en.md) · [更新日志](CHANGELOG.md) · [架构文档](docs/architecture.md)

</div>

## 关于项目

会话记录一直躺在 `~/.dsh/sessions` 里，但 agent 每次要回答「上次那个问题是怎么解决的」，都得临时手写一个读取器。这个插件把它做成两个工具：`session_archive` 负责检索、阅读、概要、导出，`session_archive_config` 负责开关与检索范围。

所有动作都是只读的，数据不出本机。

## 如何开始

### 方式一：从 npm 安装（推荐）

```sh
dsh plugin --profile <profile> add @huantian/dsh-ht-session-archive
```

`<profile>` 换成你的 profile 名（Desktop 版是 `desktop`，命令行 `dsh web` 通常是 `web`）。

零依赖、无安装脚本、无构建步骤，装完即用。

### 方式二：从 GitHub 安装

```sh
dsh plugin --profile <profile> add github:HuanTian3365/dsh-ht-session-archive
```

适合跟进最新提交。

### 方式三：本地源码（link 安装）

```sh
dsh plugin --profile <profile> add link:<本仓库绝对路径>
```

适合开发调试：源码与运行环境共用一份，改完重载插件即可生效。

> ⚠️ link 安装后目录会被监视占用，**无法直接重命名该目录**。要换路径，先卸载再移动再安装。

### 安装后

在 **设置 → 插件** 里确认 `dsh-ht-session-archive` 已启用，工具会立刻出现在 agent 的工具列表里，无需重启。

skill 也会同时出现在 skill 目录里——它随包注册，所以在任何工作区都能看到，不需要把当前目录切到本仓库。

## 如何使用

### 配置

四项设置，通过 `session_archive_config` 工具读写：

| 设置 | 默认 | 含义 |
|---|---|---|
| `allowArchiveSearch` | `true` | 设为 `false` 后所有读取动作一律拒绝。配置工具本身仍然可用，否则就没法再打开 |
| `searchWindow` | `"365d"` | `find`/`list` 默认的活跃时间下界，可写 `365d`、`1y`、`12h` 或 `"none"`。显式传 `since` 时以 `since` 为准 |
| `useIndex` | `true` | `find` 是否使用派生全文索引。`false` 强制走较慢的日志扫描 |
| `indexToolResults` | `false` | 是否把工具输出也纳入索引。索引会显著变大，下次搜索时重建 |

配置落在插件自己的 `config.json`，与 DSH 全局凭据库隔离——一条非法键不会连累 DSH 启动。

```text
session_archive_config { action: "get" }
session_archive_config { action: "set", allowArchiveSearch: false }
session_archive_config { action: "reset" }
```

### 典型任务

几个真实的提问方式：

```text
「上周三我在哪个会话里改过那个超时配置？」
  → find { query: "超时 配置", since: "7d" }

「这个项目的历史会话都有哪些？」
  → list { workspace: "<工作区名>", limit: 30 }

「上周二下午那次讨论，超时问题最后是怎么定的？」
  → timeline { since: "2026-11-24 00:00", until: "2026-11-25 03:00" }
  → 然后 read { session: "<命中的 id>", fromSeq: <序号> }

「那个会话读完了吗，还是被截断了？」
  → read 的结尾会明说：`[end of session at seq N]` 或 `[end of the requested range at seq N; later entries exist…]`

「把这几个会话导出成一份记录」
  → export { session: "id1,id2", format: "markdown" }
```

`timeline` 的每一行都带 `[会话:序号]` 锚点，可以直接拿去做 `read` 定位，不是无法验证的摘要。

## 功能概览

### 一个工具，七个动作

`session_archive` 只有一个入口，`action` 决定做什么：

| `action` | 作用 | 主要参数 |
|---|---|---|
| `find` | 按内容搜索，返回最相关的会话与命中片段 | `query`、`workspace`、`since`/`until`、`roles`、`regex`、`limit` |
| `list` | 列出会话，按最近活跃倒序 | `query`（标题/ID 过滤）、`workspace`、`since`/`until`、`createdSince`/`createdUntil` |
| `timeline` | 把一段范围内多个会话压成一条带锚点的时间线 | `since`/`until`、`workspace`、`maxSessions`、`maxEvents`、`includeAssistant` |
| `read` | 读正文，输出紧凑对话记录 | `session`、`fromSeq`/`toSeq`、`fromTurn`/`toTurn`、`roles` |
| `outline` | 每行一轮：时间跨度、步骤数、工具直方图、首尾文本 | `session`、`fromTurn`/`toTurn` |
| `export` | 导出为 markdown / json / jsonl | `session`、`format`、`path`、`roles` |
| `workspaces` | 列出各工作目录的会话数与最近活跃时间 | — |

`session` 接受完整 ID、唯一 ID 前缀或标题片段；匹配到多个时会**返回候选而不是猜一个**。多个会话可用逗号分隔，`read`、`outline`、`export` 支持批量。

`roles` 决定导出什么。默认只含对话正文（`user,assistant`）；markdown 里的工具调用与工具输出需要显式写 `roles: "all"`（或把 `tool` 写进 `roles`）。`json` / `jsonl` 是完整记录格式，不受此限。

### 双时间轴

同一个会话，「什么时候创建的」和「什么时候还在聊」经常不是一回事。所以有两组参数：

- `since` / `until` —— 按**最后活跃时间**
- `createdSince` / `createdUntil` —— 按**创建时间**

只给 `createdSince`，你能找到「这周新建的会话」；只给 `since`，你能找到「这周还在动的会话，哪怕它是八月创建的」。

### 第二个工具：配置

`session_archive_config` 读写四项设置，改动下一次调用即生效，不需要重载或重启。

### 随包 skill：`ht-session-timeline-review`

包里带一个 skill，教 agent 怎么跨会话复盘：

- 主 agent 先圈范围，然后**派一个没有继承上下文的子 agent** 去取证——这样它不会用「现在知道的事」去解释「当时为什么那么做」
- 每条结论必须带 `[会话:序号]` 锚点，可以被回原文复查
- 允许明确写「未查证」，逼它诚实而不是编造
- 保留原文用词，不改写成「用户表达了不满」

和其它历史回溯工具的区别在这里：**工具只声明能查什么，skill 声明该怎么查**。

## 工作方式

### 数据来源

通过 `ctx.sessionPersistence` 读会话、`ctx.sessionProjectionCache` 取标题，都走 Harness 自己的服务接口。存储格式（jsonl、zstd 分帧、版本迁移）的细节留在 Harness 内部，本插件不解析、不假设。

### 全文索引

`find` 维护一个私有的 SQLite FTS5 索引：

- 中文按**重叠双字 bigram**、英文按词切分，一个索引同时回答两种语言，包括两字查询（`归档`、`插件`）和两字母查询（`VM`、`AI`）
- 实测语料：637 个会话 / 95.7 MB（不含工具输出）→ 索引约 70 MB，首建约 30 秒，之后单次查询约 1 毫秒
- 索引是**派生数据，可随时删除**：删掉后下次搜索会自动在后台重建，并先用扫描路径回答这一次调用

首次搜索会慢，因为索引那时还不存在。那次调用会在后台启动构建、同时用日志扫描回答，并在结果里直说：

```text
34 session(s) matched "虚拟机" — 34 full, 0 partial — scanned 400/639 … in 4s
(building the full-text index in the background right now — this answer came from
reading the session logs, which is the slow path; repeat the search once it
finishes and it will answer from the index in milliseconds)
```

### 索引不可用时的降级

以下情况自动回落到日志扫描，并在结果头部说明是哪条路径回答的：`node:sqlite` 不可用（Node 低于 22.5）、索引文件损坏、索引正在构建、查询是正则表达式、或请求了未纳入索引的工具输出。

## 隐私与安全边界

- **只读**。七个动作没有一个会写入、修改或删除会话数据。`export` 只在你指定的位置写新文件。
- **数据不出本机**。没有网络请求，没有遥测，没有上传。搜索和索引全部在本地完成。
- **索引是本地文件**。想清除，删掉即可，它会自动重建。
- **可以整个关掉**。`allowArchiveSearch: false` 之后所有读取动作拒绝执行，连 `find` 都不例外——适合借出机器或不希望 agent 翻历史时。
- **导出的文件由你决定位置**。显式给了 `path` 就写在那儿；已存在则**拒绝覆盖**而不是默默替换。

## 重要限制

- 全文索引需要 Node 22.5 及以上（`node:sqlite`）。更低版本仍可用，但 `find` 只能走扫描，语料大时会明显变慢。
- `find` 的正则查询不走索引。
- 工具输出默认不进索引；开启 `indexToolResults` 会显著增大索引体积并触发重建。
- 会话的「最后活跃时间」来自日志文件时间戳。批量元数据写入（例如会话结束标记）可能让它略微晚于真实的最后一次对话，因此极窄的时间窗口偶尔会命中一个窗口内没有对话内容的会话——这种情况 `timeline` 会明确说明，而不是给一个沉默的空结果。
- `roles` 决定读取哪些角色（`user`、`assistant`、`tool`、`reasoning`、`injected`、`all`）。推理内容默认不展示。
- 本插件不解释、不总结、不评判会话内容，只做检索与呈现。判断留给你和 agent。

## 排查

| 现象 | 原因与处理 |
|---|---|
| 第一次 `find` 很慢 | 索引还没建。那个提示会写明；建完后同一条查询是毫秒级 |
| 搜索老是走扫描 | 检查 Node 版本（需 ≥22.5）、`useIndex` 是否为 `false`、查询是不是正则 |
| 找不到很久以前的会话 | `searchWindow` 默认 365 天。显式传 `since` 或把它设为 `"none"` |
| 所有动作都报「被配置禁用」 | `allowArchiveSearch` 为 `false`。用 `session_archive_config` 打开 |
| 会话引用报歧义 | 传完整 ID，或从返回的候选里挑一个 |
| skill 没出现在目录里 | 确认插件已启用；profile 未挂载 skill 服务时，两个工具照常工作但没有 skill 目录 |

## 反馈与贡献

问题、建议、bug 报告走 GitHub Issues：

<https://github.com/HuanTian3365/dsh-ht-session-archive/issues>

实现细节与维护者笔记见 [`docs/architecture.md`](docs/architecture.md)（[English](docs/architecture.en.md)）。

## 项目授权

MIT，见 [LICENSE](LICENSE)。

## 赞助作者

如果这个插件省了你的时间，欢迎请作者喝杯咖啡。

微信：扫码即可转账。

![微信收款码](assets/wechat.png)

支付宝：扫码即可转账。

![支付宝收款码](assets/alipay.jpg)
