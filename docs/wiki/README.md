# Codey 使用手册

Codey 是基于 Pi 的终端编码助手。普通模式用于日常工作。需要限制工具的文件和网络权限时，显式开启沙箱。

| 我想做什么 | 阅读 |
| --- | --- |
| 安装、更新、重新打开会话 | [安装与日常命令](Install.md) |
| 登录、配置 LiteLLM 等自定义网关、选择默认模型 | [登录与模型](Providers.md) |
| 配置 MCP，解决自签证书或 SAN 错误 | [MCP 与证书](MCP.md) |
| 只读规划、审查改动、建立工作树，或在 T3 中使用 Codey | [计划、审查、工作树与 T3](Workflow.md) |
| 限制工具权限、批准单次 HTTPS 请求、维护域名白名单 | [macOS 与 Linux 沙箱](Sandbox.md) |

使用 `codey --help` 查看本机已安装版本支持的选项。Codey 用户设置、登录和会话默认保存在 `~/.codey/agent`。

## 项目配置

在项目目录的 `.codey/` 下放置设置、提示词、技能、扩展或 MCP 配置。例如，将提示词保存为 `.codey/prompts/polish-drafts.md`，信任项目后即可使用 `/polish-drafts`。用 `/trust` 管理项目目录的信任决定。

只有当 `.codey/` 不存在时才回退到 `.pi/`；两者并存时不会合并。要迁移，可手动将 Codey 配置移到 `.codey/`，然后重启 Codey。若同一项目还使用原生 Pi，请复制所需文件而不是移动；原生 Pi 仍使用 `.pi/`。Codey 不会自动迁移文件，`.agents/skills/` 的发现规则也不变。
