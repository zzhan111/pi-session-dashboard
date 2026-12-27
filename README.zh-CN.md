<div align="center">

# pi-session-dashboard

**给 [pi](https://pi.dev) 的 `/dashboard`：所有会话一个面板看完，跨进程实时状态。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · 中文

</div>

<!-- TODO：放一段 GIF：几个 pi 窗格并行，/dashboard 显示 Working / Needs input，再给其中一个发 prompt -->

同时开几个 pi agent，很快就分不清哪个在干活、哪个在等你、昨天那个会话去哪了。`/dashboard` 把它们放进一个列表：

1. **当前和工作树：** 当前会话，以及它的父会话、子会话和兄弟工作树会话。
2. **其他在线 agent：** 加载了本扩展的其他 pi 进程，以及 Herdr 窗格，按 Needs input → Working → Done → Unknown → Idle 排序。
3. **历史：** 其余保存过的会话，默认折叠。

选中一项就能预览它的工作目录、Git 分支和是否有未提交改动、最近一条提问和最新的回答或工具活动。

## 安装

```bash
pi install git:github.com/zzhan111/pi-session-dashboard
```

然后 `/reload`，运行 `/dashboard`。想在面板里实时看到的每个 pi 进程都要加载本扩展。

## 能做什么

| 按键 | 作用 |
|---|---|
| `↑` `↓` / `j` `k` / `PgUp` `PgDn` | 移动 |
| `/` | 按名称、目录或会话 ID 搜索 |
| `g` | 范围：当前仓库 → 当前目录 → 全部 |
| `h` | 展开或收起历史 |
| `Enter` | 恢复历史会话（用 pi 原生的会话切换），或跳回 Herdr agent 所在终端 |
| `Tab`，再按 `Enter` | 写一条 prompt 发给选中的会话（历史会话会先恢复） |
| `w` | 把选中的空闲或历史会话分到独立的 Git 工作树（`.pi-worktrees/` 下的 `pi/<主题>-<后缀>` 分支），可选是否复制未提交改动 |
| `Esc` / `q` | 关闭，草稿保留 |

在另一个 pi 进程里打开着的会话只能预览，避免两个进程同时写同一份历史。

## 实时状态

每个 pi 进程在 `~/.pi/agent/dashboard/live/` 写一个带 5 秒心跳的小状态文件（权限 0600），面板每秒刷新。在 [Herdr](https://herdr.dev) 里运行时，还会读取 Herdr 服务里的 agent。Needs input 来自 `question` / `ask_user_question` 工具或 Herdr 的 blocked 状态。除非你自己发 prompt，否则不会调用模型。

## 搭配

- [pi-build-ui](https://github.com/zzhan111/pi-build-ui)：`Alt+K` 菜单里有 `/dashboard` 入口。

## 开发

```bash
npm test                              # 单元测试
python3 test/check-dashboard.py       # 真实 pi + tmux，不调用模型
python3 test/check-dashboard-worktrees.py
```

架构和失败处理见 [docs/dashboard-architecture.md](docs/dashboard-architecture.md)。

## 许可证

MIT
