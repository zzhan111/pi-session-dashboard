# Dashboard 架构

Dashboard 管理 Pi 会话与工作目录。Pi 执行和恢复会话；Git 管理代码、分支与工作树；Herdr 提供其他活跃 agent 的观察和终端跳转。

```mermaid
flowchart LR
    History[Pi 会话文件] --> Index[统一列表]
    Pi[当前 Pi 与进程心跳] --> Index
    Herdr[Herdr 快照与事件] --> Index
    Git[Git 公共目录与工作树] --> Scope[筛选与预览]
    Index --> View[Dashboard]
    Scope --> View
    View -->|w|Prepare[准备新工作树与子会话]
    Prepare --> Git
    Prepare --> Child[新 ID、cwd、父历史和交接消息]
    Child --> Switch[Pi 原生 switchSession]
    Switch --> Pi
```

## 数据边界

- `state.ts` 合并历史、Pi 心跳和 Herdr 记录。会话文件路径优先；原生 ID 仅在唯一时关联；缺失原生标识的 Pi 可用前台 PID 关联。不按目录猜测会话身份。
- 会话关联使用 Pi 的 `parentSessionPath`，从当前会话双向遍历父子关系，将父、子和兄弟工作树会话放在同一层。即使中间父文件缺失，已知的兄弟仍可通过共同父路径关联；不把同仓库的所有历史误当作当前会话的工作树。
- `herdr.ts` 使用独立订阅连接。事件使缓存失效，快照校正数据；订阅重建后重新取快照。断线保留 Unknown 条目，避免把失联误判为关闭。
- `workspace.ts` 按 realpath 与 Git common dir 识别目录和仓库。查询异步缓存、限制并发，手动刷新时保留旧数据直到新查询完成。
- `view.ts` 负责键盘、列表、预览和原生 Editor。选中键保持稳定；输入对象消失时退出输入模式，草稿仍归原对象。草稿只在当前 Pi 进程内保存，不写入模型上下文。
- `worktree.ts` 只负责准备 Git 工作树和子会话。`index.ts` 负责 Pi 生命周期、用户选择、安全复查和原生切换。

## 界面

所有范围采用同一三层列表：当前会话与关联工作树、其他活跃 agent、其他历史。当前会话排首位，已关闭的关联会话也在第一层并列显示；只有第三层默认折叠，`h` 展开，搜索包含全部层级。每行名称前显示 agent 标签，预览使用相同名称。

默认范围为当前仓库，包含同仓库的其他工作树。非 Git 目录按当前目录筛选。切换范围始终保留第一层会话关联组，范围筛选第二、三层；搜索则筛选全部层级。其他活跃列表包括 Idle、Done 和 Unknown。

宽屏左右显示列表与预览，窄屏上下显示。接收会话在输入框上方明确标出，外部活跃进程禁用输入；Herdr 条目按 Enter 返回终端。`w` 从当前空闲会话或已关闭的 Pi 历史创建工作树。

## 工作树流程

1. 检查当前 Pi 空闲、没有排队消息，历史来源未在其他进程打开。选择本地 HEAD、分支或最近提交；dirty 来源选择留在原目录或复制。

2. 确认实际路径、分支、提交和改动处理方式。工作树放在主工作树旁的 `.pi-worktrees/<仓库名与公共目录摘要>/`，每次使用独立 `pi/<主题>-<随机后缀>` 分支。保留当前工作目录相对于仓库根目录的位置。

3. 复制改动时分别处理 staged 与 unstaged 二进制补丁，再复制普通 untracked 文件及符号链接；保留执行权限。拒绝超大改动、特殊文件和含 submodule 的复制；ignored 文件不复制，不安装依赖，不执行 checkout hook 或 setup 脚本。

4. 父历史只读，在内存中迁移旧格式。通过 Pi 的公开 JSONL 格式创建新 ID 与 cwd，再交给 SessionManager 打开；保留完整会话树和当前分支。尚未落盘的来源保存独立 ID 的检查点，记录原内存会话 ID，避免干扰原运行时的首次落盘。

5. 子会话记录父历史路径和代码起点，并在模型上下文中说明新目录、分支、改动处理方式以及旧绝对路径需要重新核对。会话历史与代码提交分别保留其真实来源。

6. 准备期间复查来源 HEAD、历史和当前 Pi 活动；复制时比较来源补丁与 untracked 内容指纹。用原生 `switchSession` 重新建立目标目录的运行时；仅使用 `withSession` 提供的新上下文恢复原生草稿并重开 dashboard。Dashboard 草稿按新会话 ID 与 cwd 关联，不自动发送。

## 失败与生命周期

取消选择或最终确认时不创建工作树。准备失败或原生切换被取消时，保留已经创建的资源并显示路径；准备好的子会话可从历史列表恢复。冲突不会覆盖已有路径或分支。

关闭或切换会话不删除工作树。Inactive 是观察状态，不是 Git 清理授权。工作树被外部移除后，历史仍可预览；恢复会报告目录不可用。需要清理时使用 Git 的工作树流程，不强制删除 dirty 或仍有进程使用的目录。

## 依据与验证

使用本机 Pi 1.0.3 和 Herdr 0.9.1 验证。公开格式与运行时依据见 [Pi SessionManager](https://github.com/earendil-works/pi/blob/v1.0.3/packages/coding-agent/src/core/session-manager.ts)、[Pi SDK](https://github.com/earendil-works/pi/blob/v1.0.3/packages/coding-agent/docs/sdk.md)、[Git worktree](https://git-scm.com/docs/git-worktree)、[Herdr socket API](https://herdr.dev/docs/socket-api/)。当前验收记录见 [dashboard-development.md](dashboard-development.md)。
