# macOS 与 Linux 沙箱

[返回手册](README.md)

| 入口 | 项目数据 | 模型与网络 |
| --- | --- | --- |
| `codey --sandbox workspace-write` | macOS Seatbelt；当前目录或 `--workspace` 指定目录可原地编辑 | 可信宿主负责模型，工具进程断网；`https_read` 可人工审批或使用域名白名单 |
| `codey sandbox --commit HEAD --image <镜像 ID>` | Linux Docker；只复制所选提交的已跟踪文件 | 容器离线，不传入用户凭据，暂无真实模型网关 |

## macOS Seatbelt

```bash
codey --sandbox workspace-write
codey --sandbox workspace-write --workspace /path/to/task
```

允许编辑工作区及私有临时目录，包括现有 worktree 和未提交文件。用户 Home、常见凭据文件和 Git 管理路径受保护。可用 `!` 或 `!!` 执行离线命令，`!!` 的输出不进入模型上下文。退出后不会保存这次沙箱会话。MCP、扩展、项目资源自动发现和附件不可用。缺少 Seatbelt 或启动检查失败时，Codey 会停止。 [macOS 详细边界](../../codey/sandbox/macos/README.md)

在本地仓库或已注册的 Git linked worktree 根目录运行沙箱，输入 `/review` 可流式审查当前工作树的暂存、未暂存和未忽略的未跟踪文本改动。审查使用项目的忽略规则和共享 Git 目录中的 `info/exclude`。只读 Git worker 使用当前工作树的 HEAD 和索引，模型经宿主收取有大小限制的补丁，审查轮没有工具。结果直接显示在当前对话，Ctrl+C 可中止并继续输入。`/review main` 只审查从本地 `main` 与当前 HEAD 的共同祖先到 HEAD 的已提交改动。此模式忽略暂存、未暂存和未跟踪文件，只接受本地分支名。受保护文件、符号链接和非文本改动不受支持。请把其他敏感资料放在工作区外。普通模式 `/review` 仍支持原有范围。

在沙箱终端运行 `/review --commit <完整 SHA>`，只比较该本地非合并提交和它的父提交。根提交与空树比较。需要完整 40 位 SHA，父提交缺失时会停止。原生 Auto RPC 客户端可在 `get_state.codeyCommitReviewVersion` 为 `1` 时使用同一语法。macOS 沙箱 Local ACP 也支持同一语法。

沙箱终端在执行时会显示模型更新的[任务清单](Workflow.md#执行中的任务清单)。清单只报告进度。

### 终端只读 Plan

在沙箱的交互终端输入 `/plan` 或 `/plan <任务>`。目录浏览和有限文本读取由只读 Seatbelt worker 执行，也可在终端回答模型的结构化提问。Plan 中不可用手动 shell、HTTPS 审批、审查或工作树管理。`/plan cancel` 丢弃计划并回到沙箱执行模式。`/plan execute` 经确认回到原权限，必须再发一条消息才开始执行。

### macOS 沙箱 RPC 与 T3

在任务目录用 `codey --sandbox workspace-write --mode rpc` 启动 JSONL 服务。客户端可查看可用模型、选择模型、发送文本、接收流式事件和取消。默认会话保存在宿主的 `~/.codey/agent/sandbox-rpc/`，按工作区隔离。用 `--no-session` 可只在内存运行。恢复只接受同一工作区内由此入口创建的会话文件。

RPC 的文件和 Bash 工具仅由 Seatbelt 内的模型工具调用，工作区在启动时确定。RPC 完全关闭工具网络，包括已有白名单的 HTTPS 读取。附件、扩展、MCP、项目资源、手动 Bash、队列消息和斜杠命令均不可用。模型请求仍经受信任宿主发出。T3 的设置方式见 [T3 Code](Workflow.md#t3-code)。

T3 在第一条消息前就会记住会话路径。Codey 此时会为持久会话保存一个私有的原生会话头，供同一工作区恢复。普通模式、其他工作区或临时探测的会话无法在沙箱 RPC 中打开。

### 在会话中管理工作树

从带本地 `.git` 目录的仓库根目录启动沙箱，运行 `/worktree`。可从当前 HEAD 新建工作树，选择复制当前对话或开始空白对话。新工作树存放在 `~/.codey/worktrees/<ID>/<项目名>`，源工作区的未提交文件不会复制。菜单也可浏览同一仓库中已由 Codey 管理的工作树，切换或复制绝对路径。剪贴板不可用时，终端会显示可手动复制的路径。

切换成功时终端会显示新目录，并重新建立该目录的沙箱。旧目录的一次性联网审批和白名单不会继承。切换失败时保留当前会话。删除只适用于非当前的干净工作树，含未跟踪或忽略文件的工作树也会保留，分支不会删除。Git 管理需要 Xcode 或 Apple Command Line Tools，并仅支持标准 SHA‑1 仓库的有限本地配置。使用 hooks、过滤器、外置对象库、链接元数据或其他非标准配置时，管理命令可能拒绝。直接从 linked worktree 启动的沙箱可编辑文件和审查当前改动。管理工作树请从源仓库根目录启动会话。

如果提交包含受保护的路径（例如 `.codey`、`.pi` 或 `.env`），新建工作树可能在检出时被 Seatbelt 拒绝。当前会话会保留，终端会显示可能已部分创建的目录。

### HTTPS 审批与项目白名单

Agent 可通过 `https_read` 发起读取。终端会显示请求、工作目录和目的地。输入本次显示的审批码才允许读取，按 Enter 拒绝，30 秒不回答则请求过期。授权只针对这次 HTTPS GET。要维护当前工作区的精确域名列表，请在项目目录运行：

```bash
codey --sandbox workspace-write --list-domains
codey --sandbox workspace-write --allow-domain docs.example.org
codey --sandbox workspace-write --remove-domain docs.example.org
```

列表默认空，按实际工作区路径隔离，保存在宿主配置目录。授权覆盖同一个域名的合规路径，子域不继承。撤销后下次恢复询问。读取只允许公开 IPv4、HTTPS 443 及有效 TLS，限制响应大小，拒绝重定向、查询参数与文件上传。`curl`、`npm install` 等 shell 命令仍离线。`git pull` 还需要访问受保护的 Git 元数据。

- **`No models available`**：退出沙箱，在普通 Codey 用 `/login` 或修正全局网关配置，再进入沙箱。
- **Seatbelt 启动错误**：确认使用当前系统支持的 Node 和已有 `/usr/bin/sandbox-exec`。工具因隔离失败时不会回退到普通模式。
- **HTTPS 请求失败**：检查审批是否过期、站点是否提供公开 IPv4，以及目标是否需要重定向或登录。

## Linux Docker

按隔离指南从可信 Codey 提交构建本地镜像，然后使用 `docker image inspect` 取不可变镜像 ID。在任务仓库运行：

```bash
codey sandbox --commit HEAD --image "$image" --dry-run
codey sandbox --commit HEAD --image "$image"
```

`--dry-run` 只打印计划。实际运行复制所选提交，排除暂存、未暂存、未跟踪和忽略文件。容器 Home 是临时的，项目结果保留在输出所示的 `~/.codey/sandboxes/task-*/project`。检查后自行选取改动，原仓库没有自动写回。启动要求兼容的本机 Linux Docker，失败不会转为宿主运行。快照没有 Git 仓库，不能用 `/review`。 [镜像构建与隔离指南](../../codey/sandbox/README.md)

### 原生 Codey RPC Auto

兼容的原生客户端可用 `codey --sandbox=workspace-write --mode rpc --native-auto` 启动。Codey 通过启动检查后才报告 Auto 已就绪。工作区内允许的编辑和离线命令在 Seatbelt 内直接执行。工具联网、MCP、受保护路径与工作区外写入会被拒绝。

Y3 原生 Codey Auto 的 `/review` 使用同一个只读 worker，也可审查当前 linked worktree 的未提交改动。新版 Y3 原生 Codey Auto 在检测到配套 Codey 的 `codeyBaseReviewVersion: 1` 或 `codeyCommitReviewVersion: 1` 后，分别支持 `/review <本地分支>` 和 `/review --commit <完整 SHA>`。

隔离不可用时，Codey 返回明确的启动状态并退出。客户端可在新会话中提示切回 Supervised，再走已有的人工审批流程。正在运行或已保存的 Auto 会话需要原模式与工作区，不会降级，也不会迁移普通或 ACP 会话。此接口需要客户端接入。[启动与回退契约](../../codey/sandbox/macos/README.md#native-codey-rpc-auto)

### macOS 沙箱 ACP

运行 `codey acp --sandbox=workspace-write` 可由 ACP 客户端通过 stdio 启动 Codey。该入口只支持 macOS Seatbelt。工具在启动时确定的单个工作目录内运行，工具网络始终关闭。普通 ACP 不接入 T3 的逐次审批、MCP、文件系统或终端回调。附件、嵌入资源、额外工作目录和项目扩展不受支持。登录需在普通终端启动 `codey` 后输入 `/login`。T3 配置见 [ACP Local command](Workflow.md#t3-的-acp-local-command)。

Local ACP 项目聊天也支持 `/review`、`/review <本地分支>` 和 `/review --commit <完整 SHA>`。这些命令经 ACP 发送，设置页只探测命令信息。

#### ACP 权限

| 启动参数 | 新建与恢复时的权限 | 支持的切换 |
| --- | --- | --- |
| `--sandbox=workspace-write` | 现有的工作区写入策略 | 固定 |
| `--sandbox=read-only` | Supervised，项目文件只读 | 固定只读 |
| `--sandbox=workspace-write --acp-permissions` | Supervised，项目文件只读 | 兼容客户端可切换到 Auto-accept edits，允许 `write` 和 `edit` 修改工作区内允许写入的文件 |

后两种启动方式下，Bash 始终无法写入工作区，工具可使用自身的私有临时目录。Supervised 没有单次写入或联网审批，Auto 和 Full access 均不可用。两种方式共用单独的 ACP 会话存储，恢复时回到 Supervised。原有工作区写入 ACP 聊天应继续用原启动参数恢复。

供客户端验证的实验接口在 `initialize` 的 `agentCapabilities._meta["com.github.yaoshining.codey/sessionPermissions"].modes` 提供可选档位。客户端可在空闲时发送 `_com.github.yaoshining.codey/sessionPermissions/setMode`，参数为 `{ "sessionId": "…", "mode": "auto-accept-edits" }`，成功时返回实际 `mode`。`session/new` 和 `session/load` 的同名 `_meta` 返回当前 `mode`。该接口不在模型选项中公布，当前 T3 Permissions 菜单尚未连接。

#### Strict Bot ACP v1

Y3 Code 的 Bot 客户端可先运行 `codey acp --probe-bot-capabilities`。探测不需要模型账号或网络，不创建持久会话，只在标准输出返回一行 JSON。只读（v1）客户端应仅在 `protocolVersion: 1` 且 `readOnlySandbox: "supported"` 时启动：

```bash
codey acp --sandbox=read-only --strict-bot
codey acp --sandbox=read-only --strict-bot --allowed-skills-file=/path/to/skills.json
```

Strict Bot 只在通过 Seatbelt 启动检查的 macOS 上运行。它固定为 Supervised，不允许切换权限，也不支持 Plan 或审查命令。它使用独立会话存储，不能打开普通 ACP 会话。只有通过 `initialize` 确认 `agentCapabilities._meta.y3BotStrict` 后，客户端才能建立 Bot 会话。

新建和恢复时，客户端必须在 `mcpServers` 中明确传入 `type: "http"` 的 MCP 网关；传入空数组则不连接任何 MCP。不读取用户或项目的 MCP 配置和扩展。网关请求由宿主进程发起，不跟随重定向，凭据不传入 Seatbelt。网关撤销权限后，后续调用会失败。

所有 Strict Bot 版本中，`-32010` 表示 MCP 启动失败。即使网关返回 HTTP 401 或 403，也应检查网关连接或授权。`-32000` 表示已确认缺少模型凭据，`-32011` 表示没有可用或已选的模型。MCP 启动错误通过 `serverIndex` 指向请求的 `mcpServers` 数组（从 0 开始）；`serverName` 仅供显示。恢复失败不会替换当前会话，网关恢复后可以重试。

默认不加载任何技能。技能清单是 JSON 数组，例如 `[{"name":"draft-notes","path":"approved/draft-notes/SKILL.md"}]`，相对路径以清单所在目录为准。Codey 只加载清单指定的文件；`$project-skills` 也只显示这份清单。修改清单后重启 ACP 连接，已保存的会话不会重新展开已移除的技能。

需要写入时，只有探测的 `strictWritable` 报告 `protocolVersion: 2`、`status: "supported"` 和 `runtimeModes: ["approval-required"]` 才能启用 v2：

```bash
codey acp --strict-bot --strict-bot-protocol=2 --sandbox=workspace-write \
  --bot-runtime-mode=approval-required --workspace=/absolute/project
```

确认 `initialize` 的 `agentCapabilities._meta.y3BotStrict` 声明 v2 和选定的规范工作区路径。`write`、`edit`、`bash` 和每次 MCP 工具调用都需单次授权；拒绝、取消、断线或超时均不会执行待授权调用。授权不扩大 Seatbelt 权限：worker 无法联网，仍不得写入工作区外部或修改 Git 元数据及受保护的凭据文件。v1 与 v2 的会话不能混用。

如需 MCP，添加 `--bot-mcp-gateway=https://gateway.example`，仅传网关源地址；`mcpServers` 只接受同源的 `/mcp` 或 `/mcp/up/<name>`。v2 的 `--allowed-skills-file` 必须为工作区外的私有文件（权限 0600）；启动后不会重新读取。 单个 `SKILL.md` 及展开后的内容上限均为 128 KiB，frontmatter 仍限 8 KiB，哈希验证规则不变。


### Strict Bot ACP v3：完整权限档位

支持 v3 的客户端读取探测结果中的 `strictPermissions`，检查 `protocolVersion: 3`、`status: "supported"` 和 `permissionSemantics: "workspace_bound"`，然后从 `runtimeModes` 选择权限上限：

```bash
codey acp --strict-bot --strict-bot-protocol=3 --sandbox=workspace-write \
  --bot-runtime-mode=auto --workspace=/absolute/project
```

| 权限模式 | 写入和编辑 | 离线 Bash | 已授权 MCP |
| --- | --- | --- | --- |
| `approval-required` | 单次审批 | 单次审批 | 单次审批 |
| `auto-accept-edits` | 自动 | 单次审批 | 单次审批 |
| `auto` | 自动 | 自动 | 单次审批 |
| `full-access` | 自动 | 自动 | 自动 |

只读仍走 v1；原 v2 的探测、启动和审批行为保持不变。v3 与 v2 复用工作区会话存储，但每次连接都重新绑定 MCP 授权。客户端必须核验初始化返回的协议、规范工作区和 `runtimeMode`，以及 `approval: "bounded_permission_modes"`。权限选择只能在显式启动上限之内；当前会话降低档位后重新加载不会恢复较高档位。

所有 v3 档位保留同一 Seatbelt、MCP 和 Skills 隔离。这里的全权限是已授权 Bot 范围内免逐项审批，并不解除宿主隔离；自动模式采用确定性的工作区规则，不冒充 AI 审批模型。未经授权的工具不能通过模式切换获得访问权。

### Strict Bot ACP v4：宿主机完全访问

只有用户显式授权时才使用 v4。macOS 上的 `codey acp --probe-bot-capabilities` 必须报告 `strictHostAccess.status: "supported"`，客户端还必须在 `initialize` 中确认 v4、`accessScope: "host"`、`permissionSemantics: "host_full_access"`、`runtimeMode: "full-access"` 和规范工作区路径。探测或启动失败时停止，不回退到普通 ACP。[启动参数和完整声明](../../codey/sandbox/macos/README.md#strict-bot-acp-v4-host-full-access)

v4 的 Shell 以当前 macOS 用户运行，可访问用户有权使用的文件、网络和设备。工作区决定会话身份和起始目录，不限制宿主机访问范围。Codey 依然只连接显式指定的网关路由，也只加载私有清单中 SHA-256 校验通过的 Skill。取消会停止本轮的受管进程；关闭会话或断开 ACP 会结束本次授权。若只需要在工作区内免审批，请选 v3 的 `full-access`。
