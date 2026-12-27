# Dashboard

在 Pi 中运行 `/dashboard`，或从 Build UI 的 `Alt+K` 菜单选择 `/dashboard` 后按 Enter。

尚未并入 main 时，在 worktree 根目录直接加载：

```sh
pi --no-extensions -e ./extensions/build-ui.ts -e ./extensions/dashboard/index.ts
```

在其他项目目录启动时，把两个路径改为该 worktree 的绝对路径。这条命令只加载这两个扩展；这样启动后可用 `/reload` 更新代码。

面板列出所有默认会话目录中的历史、当前配置会话目录，以及接入本扩展的其他 Pi 进程。在 Herdr 内运行时，也通过本机 socket 读取该 server 的全部活跃 agent；包括没有加载此扩展的 Pi、Codex、Grok。当前会话用亮蓝 `◆` 标识，每行名称前显示 `[Pi]`、`[Codex]`、`[Grok]`、`[Claude]` 等 agent 标签。

列表在所有 scope 中保持三个层级：

1. `Current + worktrees`：当前会话及同一父子关系中的父会话、子会话和兄弟工作树会话。当前会话排首位；其余并列显示，已关闭的父会话也保留在这一层。
2. `Other live agents`：Herdr 或 Pi 心跳提供的其他活跃会话，按 Needs input、Working、Done、Unknown、Idle 和最近活动排序。
3. `History`：不属于当前会话关联组的其他历史，默认折叠。

- ↑↓ 或 j/k 选择；PgUp/PgDn 翻页，Home/End 到首尾。
- `/` 搜索名称、目录或会话 ID；Enter 保留筛选，Esc 清除。搜索框支持中文输入和粘贴。
- `g` 在当前仓库、当前目录和全部目录间循环。第一层始终保留当前会话关联组；范围筛选其他活跃会话与历史。仓库按 Git common dir 识别，包含该仓库的其他工作树；非 Git 目录默认按当前目录筛选。`r` 重新读取历史、仓库信息和实时来源。
- `h` 展开／折叠第三层历史，不隐藏第一层中的已关闭父／子会话。搜索直接包含历史，并筛选所有层级，无需先展开。活跃包括 Idle、Done 和 Unknown，不仅是 Working。
- 宽屏左右显示列表与预览，窄屏上下排列。选中即显示工作目录、Git 分支／提交／Dirty 或 Clean，以及最近一条用户消息和最新响应/工具活动；Ctrl+↑↓ 滚动预览。历史预览沿用 Pi 的会话投影，忽略其他分支并应用上下文编辑；不会修改历史文件。
- Enter 恢复选中的历史会话，使用 Pi 原生会话切换，不发送提示词。当前会话按 Enter 返回；Esc/q 关闭面板，保留原草稿。
- 当前生成尚未结束时仍可浏览；恢复其他会话须等待当前轮次结束。有输入草稿时，恢复先确认替换。
- 在另一 Pi 进程中打开的会话只供预览，须回原终端继续，避免两个进程同时修改同一份历史。Herdr agent 按 Enter 跳回其终端；预览只读取 visible 屏幕，不滚动终端，不投递 prompt。

## 输入 prompt

底部输入框的 `Prompt → 会话名` 标明接收者。Tab / Shift+Tab 切换列表和输入框；普通文字、中文输入或粘贴也可直接进入输入。列表中的 j/k、g、h、w、r、q、/ 仍是导航快捷键，以这些字符开头时先按 Tab。

- 输入模式下 Enter 发送；Shift+Enter 换行。支持中文输入法和多行粘贴，提示词作为普通消息发送，`/` 不作为命令执行。
- 选中当前会话：发送后面板保持打开，继续显示实时状态和预览。生成过程中发送的消息作为 follow-up 排队，等当前运行结束后执行。
- 选中已关闭的历史：先恢复该会话，再使用 Pi 提供的新会话上下文发送，并继续显示 dashboard 的实时状态和预览。该历史会话成为带 ◆ 的当前会话；不会另建会话。仅在列表按 Enter 恢复时返回原生对话界面。
- 其他活跃进程的输入框禁用；通过 Herdr 可按 Enter 返回其终端。当前 Pi 正忙时不能恢复历史，被拒绝的历史提示词保留在输入框中。
- Esc 从输入返回列表并保留草稿；再次 Esc 按原有规则清除筛选或关闭面板。未发送的草稿在当前 Pi 进程内按接收会话暂存，重新打开、reload 或恢复其他会话后仍可继续编辑；退出进程后清除。仅恢复历史而未发送时，选中会话的草稿带入原生输入框。
- 当前原生输入框的草稿独立保留。恢复历史仍先确认替换；取消后，两处草稿都保留，不发送消息。

## 独立工作树

选中当前空闲会话或已关闭的 Pi 历史，按 `w`：选择代码起点，决定未提交改动留在来源还是复制，确认路径／分支后创建。

- 创建新的 `pi/<主题>-<后缀>` 分支，工作树位于主工作树旁的 `.pi-worktrees/`；子会话有新的 ID、cwd 和父历史路径。原会话、文件和 Git index 保留。
- 若来源在仓库子目录内，新会话继续使用新工作树中对应的子目录。代码可以从 HEAD、本地分支／remote ref 或最近提交开始，不自动 fetch。
- `Copy changes` 只在来源 HEAD 上可选，保留 staged、unstaged、untracked 普通文件、符号链接及权限。Ignored 文件不复制，不安装依赖。含 submodule 时使用干净工作树；超过 32 MiB 的复制拒绝执行。
- 父历史保持只读；旧格式在内存迁移。未保存的当前会话先保存独立检查点，记录原 ID，原运行时仍能正常首次落盘。
- 创建后通过 Pi 原生接口切换目录与会话，自动重开 dashboard。原生输入框草稿与选中会话的 dashboard 草稿分别保留，均不自动发送。
- 准备期间复查来源 HEAD 和历史；复制时还复查来源改动，当前 Pi 活动变化也会停止切换。切换被取消、准备失败时，显示已创建工作树／会话的恢复路径；可从历史列表恢复准备好的子会话。
- `w` 在当前运行或有排队消息时不可用；其他活跃进程仍只供预览和跳回终端。
- 关闭会话不删除工作树。工作树被外部移除时，历史仍可预览，但不能直接恢复到缺失目录。

完整架构和失败处理见 [dashboard-architecture.md](dashboard-architecture.md)。

## 实时状态

每个加载本扩展的 TUI 进程上报当前会话的状态、有限长度预览和 5 秒心跳；面板每秒更新。心跳不改变最近活动顺序。参与测试的每个 Pi 都需要加载本扩展；安装到自动发现目录后，已打开的 Pi 可用 `/reload` 接入。

Working 来自真实运行状态；Idle 表示当前没有模型轮次在运行，不表示任务完成。执行 `question` / `ask_user_question` 或收到现有 `herdr:blocked` 事件时显示 Needs input。其他扩展自定义的等待界面需要接入相同事件才能识别。

Herdr 的 blocked 映射为 Needs input；Done 沿用 Herdr 的完成标记，Unknown 表示状态无法确定。断线时保留最后已知 agent 并标为 Unknown，重连后以新快照校正；不会把掉线当作进程退出。

Inactive 表示没有有效 Pi 心跳或 Herdr 记录，不能据此断定进程已关闭。超过 15 秒未更新或进程已退出的记录不再视为在线。历史会话在打开面板、按 r 或在线会话集合变化时重新发现；选中历史的预览按文件变化更新。

状态文件放在 `getAgentDir()/dashboard/live/`（默认 `~/.pi/agent/dashboard/live/`），每个扩展实例独立写入，临时文件原子替换，目录和文件权限为 0700 / 0600。正常退出、切换和 reload 清理自身记录；异常退出的记录自动失效。此目录已排除 Git 跟踪。

面板使用 Pi 的公开扩展与会话接口；只有主动发送 prompt 才触发原生模型调用，没有新增多代理调度。跨进程发送、取消其他进程及接管运行中会话不在此阶段。

## 验证

`python test/check-dashboard-worktrees.py`：使用真实 Git 与 Pi SessionManager，验证代码起点、二进制 staged／unstaged、untracked／权限／链接、忽略文件、父历史不可变、旧格式、当前分支、子目录、未保存检查点、冲突、并发变化及恢复。

`python test/check-dashboard-layout.py`：验证 Git common dir、工作树、符号链接与目录筛选，历史折叠、选择和草稿稳定性、外部 agent 只读，以及 48 种尺寸的宽度与长草稿光标约束。

`python test/check-dashboard-sources.py`：在 Pi 扩展解释器中验证会话去重、权威状态、Unix socket 协议、事件与快照竞态、重连、超时与取消；使用临时服务，不操纵真实 agent。

`python test/check-dashboard.py`：使用本机 Pi 1.0.3 和隔离 tmux 服务、临时配置与会话。用本地文件驱动的流式 provider 验证状态、预览、恢复、清理及折叠工具历史的重载；同时核对 Unicode/多行 prompt 的接收会话、忙碌时排队、草稿保留及取消确认。还验证新工作树中的原生 bash cwd、历史派生、父历史／两处草稿保留，以及原生切换取消后的恢复。不联网调用模型。

可运行 `python test/check-dashboard.py --artifacts /tmp/pi-dashboard-review` 保存代表性 TUI 文本与 SVG 画面，用于布局复查。
