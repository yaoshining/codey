# 安装与日常命令

[返回手册](README.md)

## 安装正式版本（推荐）

从 [GitHub 最新正式发布](https://github.com/yaoshining/codey/releases/latest) 下载对应系统和架构的版本包。Codey 0.3.0 基于 Pi 1.12.0，支持 macOS、Linux 的 arm64/x64，以及 Windows x64。先准备与系统架构一致的 Node.js 22.19 或更新版本。安装器验证 SHA-256 校验和并进行实际安装检查，无需 sudo、Git、下载源码或运行 npm install。

### macOS / Linux

使用 curl：

```bash
curl -fL --retry 3 https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh -o install-codey.sh && bash install-codey.sh 0.3.0
```

或使用 wget 下载脚本：

```bash
wget -O install-codey.sh https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh && bash install-codey.sh 0.3.0
```

当前 Unix 安装脚本内部仍使用 curl 下载校验清单和运行包，因此选择 wget 时也需要系统安装 curl。安装完成后执行：

```bash
export PATH="$HOME/.local/bin:$PATH"
codey --version
codey --pi-version
```

### Windows x64

在 PowerShell 中运行：

```powershell
Invoke-WebRequest https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/Install-Codey.ps1 -OutFile Install-Codey.ps1
if ((Get-FileHash .\Install-Codey.ps1 -Algorithm SHA256 -ErrorAction Stop).Hash -eq '42e95725a0632bec2ff045bd3eac13b770e59f79783dc9c49fdfd0858bd7b920') {
    Unblock-File .\Install-Codey.ps1 -ErrorAction Stop
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-Codey.ps1 0.3.0
} else {
    throw 'Release installer SHA256 mismatch.'
}
codey --version
```

先核对 0.3.0 安装脚本的 SHA-256，再仅解除该文件的下载标记；`RemoteSigned` 仅作用于新启动的 PowerShell 进程，不修改系统或用户的执行策略。如果设备由组织管理，请遵守其组策略。其他版本请核对对应发行版的脚本摘要。

如果当前终端尚未刷新 PATH，重新打开 PowerShell。正式版与源码安装使用不同的安装目录，保留原版本和配置。

从首个包含自更新功能的正式版起，`codey update --check` 只查询当前和最新 Codey 版本，`codey update` 验证并安装较新的正式版，不更新 Pi，也不修改设置、会话或登录数据。0.3.0 等尚未包含该功能的版本，仍需下载并验证目标版本的安装脚本，指定确切版本号升级。有意回滚时同样使用对应版本的安装脚本，并保持安装目录和 bin 目录不变。源码安装请更新到另一个已审查的提交。详情见[安装、升级和回滚指南](../../codey/README.md#upgrade-rollback-and-stable-links)。

macOS 版支持严格 Bot ACP v1/v2/v3、五种权限选择、128 KiB Skill 白名单。支持 v4 的 Codey 与 Y3 Code 版本还可协商[宿主机完全访问](Sandbox.md#strict-bot-acp-v4宿主机完全访问)，需用户显式授权。Linux 与 Windows 支持普通 Codey 会话，不支持 macOS Seatbelt 协议。[新版功能与发布说明](../../codey/CHANGELOG.md)

## 从源码安装已审查提交（开发用途）

需要 Git、curl、tar、npm，以及 Node.js 22.19 或更新版本。如果需要测试尚未正式发布的源码，请按 [已审查提交安装指南](../../codey/README.md#install-a-reviewed-commit) 使用完整 40 位 SHA。源码安装仍需下载 npm 依赖。

## 常用命令

| 输入 | 作用 |
| --- | --- |
| `codey` | 从当前目录开启交互会话 |
| `codey --help` | 查看命令行选项 |
| `codey --version` | 查看 Codey 版本 |
| `codey --pi-version` | 查看底层 Pi 运行时版本 |
| `codey --resume` | 选择一个已保存的会话 |
| `/login` | 配置已列出的模型服务商登录 |
| `/provider` | 添加或编辑自定义模型网关和模型 ID |
| `/model` | 选择当前会话的模型 |
| `/mcp` | 管理已配置的 MCP 服务 |
| `/review`、`/worktree` | 审查改动或管理工作树 |
| `/quit` | 退出 |

如果 shell 报 `command not found`，按安装输出执行 PATH 设置。如果登录正常但模型列表为空，检查启动的是否是 `codey`、配置是否在有效用户目录。普通模式默认使用 `~/.codey/agent`，显式 `--agent-dir <目录>` 优先于 `CODEY_CODING_AGENT_DIR`。安装器不会自动导入 `~/.pi/agent`。 [用户目录与手动共享](../../codey/README.md#user-directories-and-explicit-sharing)
