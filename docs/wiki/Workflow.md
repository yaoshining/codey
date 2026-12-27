# 计划、审查、工作树与 T3

[返回手册](README.md)

## 结构化提问

普通 Codey 交互终端和 Plan 模式都可以在当前轮询问需求或偏好。每次显示一个简短问题和 2–4 个带说明的选项，可能标记推荐项。初始焦点在取消，推荐项需要你主动选择。也可以输入自己的答案。选完还需选择 `Send answer`，关闭或取消不会替你作答。确认后答案回到当前轮和模式。该交互不授予权限，也不会切换模式。要求精简工具时，可在工具列表中保留 `ask_user`。

macOS Seatbelt 终端同样支持提问。输入选项编号或选择自定义答案，核对内容后输入终端显示的本次确认码。直接按 Enter 或用 Ctrl+C 可以取消。

普通 Pi RPC、沙箱 Pi RPC、打印和 JSON 入口以文字列出选项后结束本轮，可在下一条聊天消息中回答。文字回复按正常消息处理。Local ACP 客户端在握手时声明支持 ACP 表单，就可以显示选项及自定义答案，由客户端提交后继续本轮。未声明表单支持的 T3、Y3Code 或其他 ACP 客户端使用相同的文字回退。取消或超时后，迟到的表单答复会被丢弃。Linux Docker 沙箱入口未接入这项交互。

新版 Y3 Code 的原生 Codey 提供方也使用同一轮的提问卡片。可以点选、自填一行短答案，或关闭卡片取消。回答会回到提出问题的那一轮。在服务端 Codey 进程仍运行时，同一会话可在另一台配对设备打开并接手。客户端断开不会自动作答，服务端进程结束后也不会恢复待答问题。此入口需要配套的新版 Y3 Code 和 Codey。旧客户端、独立 RPC 和 ACP 沿用各自的行为。

原生 Auto 的普通对话也提供结构化提问接口。客户端从 `get_state` 读取 `codeyQuestionVersion: 1`，再在空闲时发送 `{"type":"enable_codey_question_ui","version":1}`。成功后，同一连接使用 Codey v1 的 `extension_ui_request`（`select`、标题前缀 `codey.ask_user.v1:`）和 `extension_ui_response`。回答需使用请求的 `id`，以 `value` 提交 JSON 字符串 `{"optionId":"…"}` 或 `{"custom":"…"}`，取消则发送 `cancelled: true`。客户端须在重连后重新协商。Y3 Code 已支持原生 Auto 普通对话的结构化提问，旧客户端继续使用文字回退。Auto 的 Plan 也复用同一提问协议。

## Plan 模式

在普通 Codey 交互终端输入 `/plan` 进入 Plan 模式，也可以直接输入 `/plan <任务>`。底栏显示 `Plan · read-only`。像平常一样回答澄清问题，计划会显示在当前对话。对话里的「开始实现」仍按规划请求处理。

Plan 的模型请求仅提供工作区目录浏览与小型文本文件读取。它跳过符号链接、隐藏目录和常见凭据路径，不调用 shell、普通写工具、扩展工具或 MCP。对话会显示探索状态与成功检查次数。单个路径不可读时可继续检查。遇到未声明工具或耗尽探索预算时，Codey 会用同一个模型、原始任务和已取得的观察做一次无工具收尾，请模型说明待确认的信息。读取的文本会发给你所选的模型。Codey 继续通过普通会话记录展示规划对话。

用配置的中断键取消当前请求。`/plan cancel` 丢弃规划上下文并留在只读模式。要实施，输入 `/plan execute` 并选择切换，之后再提交一条明确的执行请求。切换只恢复进入 Plan 前的工具，不会立即请求模型或执行计划。已保存的 Plan 会话恢复为只读，也不会自动运行。全新的 Plan-only 会话沿用 Pi 的保存规则，尚无普通对话时可能没有可恢复的会话文件。

新版 Y3 Code 的原生 Codey 提供方也支持在聊天输入 `/plan` 或 `/plan <任务>`。提问和计划显示在当前会话。输入 `/plan execute` 并主动确认后，需要再发一条消息才开始执行。独立 Pi RPC、打印／JSON 和 Linux Docker 沙箱没有接入这个 Plan 入口。macOS Seatbelt 终端和 Local ACP 的用法见下文。Plan 工具限制针对模型，进程内已安装的可信扩展仍由普通 Codey 加载。

### macOS 沙箱终端的只读 Plan

在 `codey --sandbox workspace-write` 中输入 `/plan` 或 `/plan <任务>`。提示符变为 `codey-plan>`。该模式使用 Seatbelt 只读工作区检查与结构化提问，模型回复显示在当前终端。手动 shell、联网审批、审查和工作树管理在此模式下不可用。

Ctrl+C 中止当前规划请求，并保持只读状态。`/plan cancel` 丢弃计划并回到原来的沙箱执行模式。`/plan execute` 要求明确确认，确认后只恢复进入 Plan 前的权限，仍需另发一条执行消息。该终端的计划随会话退出而丢弃。

### 原生 Auto RPC 的只读 Plan

用 `codey --sandbox=workspace-write --mode rpc --native-auto --native-auto-plan` 显式启用并开始一个新会话。客户端可从 `get_state` 读取 `codeyPlanVersion: 1` 和 `codeyPlanActive`。发送 `prompt`，内容为 `/plan` 或 `/plan <任务>`。规划期间只提供 Seatbelt 内的只读目录浏览、小型文本读取和提问。普通消息仍留在 Plan。客户端可按现有 v1 协议接收提问卡片，或在文字回退中回复。发送 `abort` 中断当前轮，或在空闲时用 `/plan cancel` 清除计划并保留只读状态。

看到计划后，向 `prompt` 发送 `/plan execute`。客户端应让用户明确确认，再用 `confirm_codey_plan` 回传响应中 `codeyPlanConfirmation.token` 的值。确认只恢复原有 Auto 权限，执行需要用户另发一条消息。确认令牌仅在当前连接和当前请求中有效。持久会话重开后保留只读状态。已经确认、尚待执行的计划也会保留，随首条明确的执行请求交接一次。新建另一份 Plan 会替换此前待交接的计划。默认 Auto 沿用原有会话目录，兼容现有 Y3 Code 的新建和恢复。显式启用 Plan 的会话使用带版本的私有目录，恢复时也要传入 `--native-auto-plan`。旧 Codey 会拒绝恢复该目录里的会话。Y3 Code 尚未接入 Plan 启动和确认流程。

### macOS 沙箱 Local ACP 的只读 Plan

在 Local command 的启动参数中使用 `acp`、`--sandbox=workspace-write` 和 `--acp-plan`，然后新建一条聊天。固定只读启动也可使用 `--sandbox=read-only`。输入 `/plan` 或 `/plan <任务>` 后，本轮和后续消息只用 Seatbelt 的只读目录和文本检查及结构化提问。审查、文件写入、Shell、MCP 和工具联网都不可用。

输入 `/plan execute` 后，在客户端表单选择 **Return to execution**，再另发一条消息才会开始执行。拒绝、关闭表单或等待超时会留在 Plan。没有表单支持的客户端不能确认执行，可以输入 `/plan cancel` 丢弃计划并回到原沙箱模式。停止当前模型请求会保留只读状态。恢复会话要使用同样的启动选项和工作区，旧 ACP 会话继续使用原参数。

## 执行中的任务清单

普通 Codey 和 macOS 沙箱终端执行时，模型可以用 `update_plan` 更新多步任务的进度。终端会随工具执行显示清单，macOS 沙箱终端会把每次更新直接显示在当前对话。每次提交完整列表，其中最多一项为 `in_progress`。空列表会清除当前清单。更新只报告进度，沿用当前执行权限，也不写项目文件。此工具不依赖 `/plan`，只读 Plan 中不可用。

普通 Codey RPC 和 macOS 原生 Auto RPC 都通过成功的 `tool_execution_end` 发送快照。宿主应只接收 `toolName: "update_plan"`、`isError: false`、没有 `parentToolCallId` 且有当前活跃回合的事件，从 `result.details.codeyTaskList` 读取数据。例如：

```json
{
  "version": 1,
  "explanation": "已检查输入",
  "plan": [
    {"step": "检查输入", "status": "completed"},
    {"step": "实现并验证", "status": "in_progress"}
  ]
}
```

版本 1 的状态为 `pending`、`in_progress` 和 `completed`。`explanation` 可省略。宿主应验证版本和字段，再用最新快照替换同一回合的 `todo_list`。使用自己的会话与回合 ID 关联，由 `toolCallId` 去重。忽略无效版本、未完成工具事件和回合外或历史回放的数据。模型输出的聊天文本和工具参数都不是快照。支持该接口的新版 Y3 原生 Codey 提供方会显示任务清单。

macOS 沙箱 Local ACP 通过 ACP v1 的 `session/update` 发送执行中的完整 `plan` 清单。支持该事件的客户端可在对话中显示进度，空清单用于清除。它只报告执行进度。Local ACP 的只读审查轮和设置页探测不会调用这个工具。

## 审查改动

| 命令 | 范围 |
| --- | --- |
| `/review` | 暂存、未暂存及 Git 未忽略的未跟踪文件 |
| `/review --interactive` | 在普通终端、macOS 沙箱终端或支持 ACP 表单的 Local ACP 客户端中选择审查范围。最多列出 20 个本地分支或 HEAD 的近期非合并提交，也可手动输入。取消不会开始审查。 |
| `/review main` | 本地 `main` 和 HEAD 的共同祖先到 HEAD 的已提交改动 |
| `/review origin/main` | 使用本地已存在的 `origin/main` 引用，审查已提交改动 |
| `/review --commit <完整 SHA>` | 指定提交相对于其父提交的改动。根提交与空树比较。 |

普通终端和 macOS 沙箱终端支持单提交审查。提供本地非合并提交的完整 40 位 SHA。该模式只读取 Git 对象，忽略工作区和索引中的改动。原生 Auto RPC 客户端可在 `get_state.codeyCommitReviewVersion` 为 `1` 时使用同一语法。macOS 沙箱 Local ACP 也支持同一语法。

审查开始与结束标记出现在对话区。它将一次有界的 diff 交给所选模型，按优先级汇报问题和文件行号。它不写审查文件、工作树或索引。在线模型可能收到未发布代码并产生费用。输入上限为 64 KiB 和 100 个未跟踪文件，过大时请缩小范围。终端中可以按 Esc 或当前配置的中断键取消。 [审查详情](../../codey/README.md#review-changes)

## 工作树

在普通终端里输入 `/worktree`，可以把当前对话复制到新工作树、开启空白会话，或浏览工作树。切换目录需要已保存的会话。原目录的暂存、未提交文件和旧会话留在原处。默认目录为 `~/.codey/worktrees/<随机 ID>/<项目名>/`。

```bash
codey worktree fix-tests --base main
codey worktree list
codey worktree delete <id>
```

创建命令从指定基准的已提交状态开始，默认基准是 `HEAD`。删除保留分支，只适用于 Codey 管理的工作树。当前目录位于工作树根或子目录时无法删除，有改动的工作树也会保留。工作树与原仓库共享 Git 对象和引用。需要隔离文件权限时另选沙箱。 [更多工作树用法](../../codey/README.md#work-in-a-separate-git-checkout)

## T3 Code

在 T3 Code v0.1.11 的 Pi provider 设置中，**Binary path** 填运行 T3 服务的机器上 `codey-t3` 的绝对路径，默认 `~/.local/bin/codey-t3`。这里的 `~` 应替换成实际家目录。保存并刷新 provider。这个入口让 T3 的 `--version` 探测读到 Pi 运行时版本，平时调用仍用 Codey 的配置与 RPC。远程使用时，客户端本机的安装路径可能与 T3 服务端不同。[T3 设置详情](../../codey/README.md#t3-code-v0111)

在运行 T3 服务的 Mac 上，可为 Pi provider 的 **Launch arguments** 加入 `--sandbox=workspace-write`，继续使用上述 `codey-t3` 路径。T3 会加上 `--mode rpc`。沙箱使用 T3 启动进程时指定的项目目录，由 Codey 的 Seatbelt 规则约束工具。请在普通 `codey` 完成登录。

启用沙箱后，请在同一个项目新建一条**空白聊天**。后续保持沙箱启动参数和工作目录，打开这条聊天即可恢复，哪怕上次还没发出第一条消息。已有普通 Pi 或 Codey 聊天请继续用普通入口打开。旧聊天不会自动迁移或清空。

如果旧聊天显示 `Starting Pi` 后报 `Pi transport closed during status reset`，请查看 T3 服务日志中在它之前的 `switch_session` 错误，再确认该聊天是否由沙箱在当前工作目录创建。模式或目录不匹配时，可在沙箱里新建空白聊天，把原聊天留在原来的模式和目录。

沙箱支持模型选择、文本对话、流式响应、取消和同工作区恢复。T3 的审批交互、浏览器、附件、服务档位、扩展和跨工作区恢复目前不可用。[沙箱 RPC 边界](Sandbox.md#macos-沙箱-rpc-与-t3)

普通 Codey 和原生 Codey RPC 的 `tool_search` 搜索尚未加载的工具。按工具名查询时，结果会标明已加载的延迟工具，例如 `watch_pull_request`。同一次搜索也可能加载其他相关工具。如果工具既不在搜索结果里，也不在当前工具清单里，请检查客户端是否向当前会话提供了它。

### Y3 原生 Codey worktree

支持启动信任协议的 Linux 或 macOS 主机上，Y3 与 Codey 搭配时，未决定的 worktree 会在首条请求前显示信任选择。**Trust for this launch** 允许当前 Codey 进程加载该 worktree 的项目设置、扩展、技能、提示词和 MCP。**Continue without trust**、取消和超时保持限制。这次选择只用于当前启动。Codey 会复核目标，已有拒绝和 `--no-approve` 优先。

若 Y3 保存了此 worktree 的创建记录，Codey 会交叉核对 Git 的 worktree 登记。原仓库已明确可信时，该 worktree 可沿用决定，信任表无需新增条目。源目录搬迁后，旧的创建记录不能授权继承。Git 仍可确认实际工作树时，Codey 会询问这一次是否信任该工作树。受管环境、委派线程和原生 Auto 沿用各自的启动路径。旧版组合继续使用现有信任行为。[Y3 接入](https://github.com/yaoshining/y3code/pull/15)

### T3 的 ACP Local command

在运行 T3 服务的 Mac 上，添加 **ACP Provider → Local command**。在 **Executable** 填 `codey` 的绝对路径，例如 `/Users/yourname/.local/bin/codey`。在 **Arguments** 中分两行填 `acp` 和 `--sandbox=workspace-write`。先在普通 Codey 用 `/login` 配好模型，再回 T3 新建一条使用此 ACP provider 的空白聊天。T3 服务的 PATH 需要包含 Node.js。

Codey 通过 stdio 协商 ACP v1，支持文本流、模型和推理档位、停止对话以及在同一工作目录恢复。ACP 会话与 Pi RPC 和普通 Codey 会话分开保存。使用相同的 provider 和工作目录重新打开已建立的 ACP 聊天即可续接。

在项目聊天发一条单独的 `/review`、`/review <本地分支>` 或 `/review --commit <完整 SHA>` 可启动对应范围的只读审查，结果流式显示。审查不带聊天历史或可调用工具，也不生成项目文件。支持 ACP 表单的客户端可发 `/review --interactive`，先选范围，再选本地分支或提交，也可用表单的自定义答案手动输入。取消选择不启动审查。客户端不支持表单时，可直接使用前三条命令。设置页只展示命令信息。

**Permissions 菜单尚未接线。** T3 Beta 0.1.13 的 Local command adapter 不会把主界面的四档选择发送给 Codey。原有 `--sandbox=workspace-write` 启动参数下，即使界面显示 Supervised，工具仍可编辑工作区内允许写入的文件。如果需要固定只读，另建一条使用 `acp` 和 `--sandbox=read-only` 的 Local command 配置，再新建聊天。Codey 按启动配置执行，工具网络始终关闭。[ACP 权限选项](Sandbox.md#acp-权限)

在 T3 设置中刷新此 provider，可读取普通 Codey 已配置的模型和每个模型的推理档位。通过 `/provider` 添加的模型在 ACP 列表中直接显示网关模型 ID，例如 `openai/gpt-6.2-sol`，选择仍使用包含 provider 的完整 ID。设置页从 T3 服务目录探测模型和个人技能名称、描述。要开始对话，请打开实际项目，让 Codey 在该项目启动 Seatbelt。

Codey ACP 在 `configOptions` 的模型选项与兼容的 `models.availableModels` 条目中提供可选扩展 `_meta["com.github.yaoshining.codey/subProvider"]`。值是 `{ "id": "litellm", "displayName": "LiteLLM" }` 这类对象，来自已通过校验的 `/provider` 配置。`displayName` 可供客户端画尾标。Settings 探测和普通会话使用相同字段，模型 `name` 保持 `openai/gpt-6.2-sol`，选择值仍是 `litellm/openai/gpt-6.2-sol`。扩展仅包含提供商 ID 和显示名。当前 T3 Local ACP adapter 尚未映射该扩展，需要客户端接入后才有灰色尾标。

#### 在 T3 中使用 Codey 技能

- 个人技能可放在 `~/.agents/skills/<name>/SKILL.md` 或 `~/.codey/agent/skills/<name>/SKILL.md`，同名时优先使用 Codey 目录。刷新 Local ACP provider 后，在对话框输入 `$` 查找并点选技能。如果 T3 已开启在 `/` 菜单显示技能，也可从那里点选。
- 项目技能放在所选工作区根目录的 `.agents/skills/<name>/SKILL.md`。在实际项目聊天发送 `$project-skills`，即可在当前对话内列出项目技能，无需请求模型。发送 `$<name>` 使用技能。当前 T3 Local ACP 菜单按 provider 共用，因此菜单只显示个人技能和同一个项目列表入口。
- `SKILL.md` 的 YAML 头需有 `name` 和 `description`，名称须与目录相同，使用小写 ASCII 字母、数字和连字符，最多 64 字符。`user-invocable: false` 的技能不会加载。同名时已可用的个人技能优先，其次是当前项目的技能，最后才是待核准提示。把 `$<name>` 放在消息开头可传参，如 `$draft-notes 修订第二段`。正文中的 `$ARGUMENTS` 会替换为字面参数。消息中间的 `$<name>` 只选取技能，整条消息仍作为请求。
- 所选正文随本轮用户消息发送给所选模型。Seatbelt 从工作区读取项目技能，目录链接的最终目标必须在当前工作区内，`SKILL.md` 须为普通文件。单文件上限 128 KiB，菜单最多列 64 项。普通终端和 Pi RPC 沿用各自的技能机制。
- 个人技能目录链接可自动指向上述两个个人技能根目录内的技能。个人目录和文件须归当前用户所有，且群组和其他用户无写权限。外部目录链接须单独核准，见下方。损坏、循环或越界链接会被跳过。
- 从其他 provider 切到 Codey ACP 后，`$project-skills` 仍在本地执行，交接历史保留给下一次模型请求。若 T3 文本中出现多个交接分隔符，Codey 将整段作为普通对话内容处理。

**核准外部个人技能链接。** 符合文件类型、所有者和大小限制的个人外链会自动出现在 T3 技能菜单，标为 `approval required before use`。占位条目只使用链接名和固定说明。点选后 Codey 会在本地显示核准步骤，本轮不会调用模型。运行 `codey acp skills inspect <name>` 查看链接当前指向的 `SKILL.md` 和 SHA-256。核对内容和来源后，运行 `codey acp skills trust <name> '<输出中的 path>' '<输出中的 sha256>'`，刷新 T3 Local ACP provider，再重新连接 ACP 会话。路径含空格时请加引号。审批只适用于精确文件和字节内容，内容或目标变化会恢复为待核准。用 `codey acp skills untrust <name>` 撤销旧核准。外部文件须归当前用户所有，且不能有 `other` 写权限。

技能正文提供提示。Codey ACP 跳过动态 shell 模板，也不会加载任何技能脚本、插件、钩子或浏览器工具。Codex 的管理员目录、祖先目录扫描及 Claude Code 的 `.claude/skills` 分发不属于 Codey ACP 的发现范围。

ACP 接入**不会让模型读到 T3 跨线程引用的正文**。引用以客户端实际传入的文字或 URI 为准，Codey 不打开链接，也不接入 T3 附带的 MCP。若需要本轮模型查看另一条聊天的内容，可把你允许分享的摘录直接贴进当前聊天。后续读取工具需要验证 T3 能否把授权绑定到本轮由用户选中的那一条引用，并限制可返回的数据范围。
