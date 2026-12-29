# 登录与模型

[返回手册](README.md)

在普通 `codey` 中运行 `/login`，从菜单列出的服务商中选择账户登录或 API key 登录。已有账户登录和 API key 由 Codey 本地保管。运行 `/model` 选择可用模型。`/logout` 移除已保存凭据，环境变量提供的密钥继续生效。

## 华为 DevEco（原生 Provider）

从 Codey 0.2.1 开始，直接执行 `/login` → **Sign in with an account** → **Huawei DevEco**，在浏览器完成本人授权。Codey 自动查询华为账号实际可用的模型目录，再通过 `/model` 选择 `[deveco]`。也可以在终端使用下面的命令：

```bash
codey auth login deveco
codey --list-models deveco
```

使用 Codey 0.2.2 或更新版本，授权成功后在 Y3 中刷新 Codey provider，即可同时看到 `deveco/<模型 ID>` 与已有自定义服务商（例如 LiteLLM）；Y3 只读取本机已授权模型缓存，不会再次发起 OAuth 或网络目录查询。自动发现模式不需要环境变量、额外代理或 ACP；服务商 ID 为 `deveco`，不是 `opencode` 或 `deepseek`。目录未提供可信价格时显示 `pricing unknown`，用量成本数字不能视作真实报价或免费承诺。若之前使用 0.2.0 显式 profile，升级后取消该变量并通过普通 Codey 重新本人授权一次即可切换默认发现模式；若继续使用高级 profile 则仍需为该配置授权。

### Codey 0.2.0 与高级显式配置

原生 Huawei DevEco provider 的 ID 是 `deveco`。它与 `opencode` 或 `deepseek` 下的同名模型不是同一个调用渠道。已发布的 0.2.0 启用前必须在运行 Codey 的宿主进程配置 `CODEY_DEVECO_OAUTH_PROFILE`，列出你获授权的模型和能力。在支持默认自动发现的版本中，下面的显式配置可以作为更严格的运营者模型白名单。以下是已验收的 DeepSeek V4.1 Flash 模型配置示例；`cost` 是本地用量估算配置，示例数值不是华为报价，请依实际服务条款填写。不要自动承诺免费或账号一定有模型权限。

```bash
export CODEY_DEVECO_OAUTH_PROFILE='{"models":[{"id":"DeepSeek-V4.1-Flash-1214","name":"DeepSeek V4.1 Flash","reasoning":true,"input":["text","image"],"contextWindow":1000000,"maxTokens":131072,"cost":{"input":1,"output":1,"cacheRead":1,"cacheWrite":1}}]}'
codey auth login deveco
codey auth check --provider deveco --no-refresh
codey --list-models deveco
```

登录会打开浏览器，由本人完成华为账号授权；账户真实权限和地区/实名条件由服务方验证。无需 ACP 或额外代理服务，不导入官方客户端的凭据。授权成功且目录中存在认可模型时，用 `/model` 选择 `[deveco]`，或运行 `codey --provider deveco --model DeepSeek-V4.1-Flash-1214`。若换了网关/登录配置，需要重新授权。可将非密钥 profile 配置加入自己的 shell 启动配置；从 Y3 启动时，也必须让实际运行 Codey 的宿主进程加载该配置。

详情见 [DevEco Provider 配置](https://github.com/yaoshining/codey/blob/main/codey/docs/deveco-provider.md)。

## 用 `/provider` 添加或编辑连接

在普通终端的 Codey 中运行 `/provider`。选择 **Add provider**，输入服务商名称，再选 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages。填网关提供的 Base URL，并独立选择 **API Key** 或 **No authentication**。默认使用 HTTPS，公网端点必须使用 HTTPS。数字回环地址 `127.0.0.1` 或 `[::1]` 的本地开发服务可以直接用 HTTP。

名称可用 ASCII 大小写字母，最多 40 个字符，以字母开头，后续可用字母、数字、连字符和下划线。例如，输入 `LiteLLM` 会保留显示名，内部 ID 为 `litellm`。`/provider` 会显示名称和 ID，`/model` 的模型标签可以显示 `LiteLLM/模型ID`，服务商徽标仍显示内部 ID。文件名、默认模型设置和 `codey --provider litellm` 使用小写 ID。大小写写法共用同一个 ID，已被自定义服务商、内置服务商或已保存登录占用的 ID 无法再次添加。

可以选择 **Discover via the model catalog** 读取模型目录。向导会沿同一目录地址分页并去重，无需选中所有模型。搜索会先显示完整 ID 匹配，再显示前缀和其他包含匹配。目录只表示网关公布的模型 ID。遇到请求中断或保护上限时，会标明已加载条数；若能从断点继续，选择 **Continue loading model catalog**，也可从头重试。一次最多保存 500 个选中的模型。

端点没有目录、目录请求失败或想追加别名时，选择 **Enter model IDs manually**，填单个 ID 或 JSON 数组，例如 `["model-a", "model-b"]`。向导不会发送聊天请求。保存后用 `/model` 选择；若目录还在刷新，可执行一次 `/reload`。

用 **Edit provider or models** 修改端点、协议、认证或模型列表，用 **Replace API key** 换密钥。端点或协议变更时，填入新连接的密钥。保存前会显示修改范围，取消时不会写入。向导管理的配置和掩码录入的密钥保存在默认宿主目录 `~/.codey/agent/custom-providers/`，其中每个文件只供当前用户访问。`models.json` 和 `/login` 的标准凭据文件照旧。使用 `/provider` 管理这些连接的密钥。

用 **Rename display name** 为现有连接设置新的显示名，例如把 `litellm` 显示为 `NAS-LiteLLM`。显示名遵循上面的 ASCII 字符规则。多个连接可以使用同一显示名，选择时按括号里的 ID 区分。文件、默认模型、历史关联和命令行仍使用原来的 ID，例如 `codey --provider litellm`。

用 **Delete provider** 移除向导保存的连接、模型列表和随连接保存的密钥及 LAN HTTP 授权。确认菜单默认选中 **Cancel**。若该连接是当前模型或默认模型，请先在 `/model` 亲自切换，必要时设为新的默认模型。如果已将它限定在会话的模型范围内，先在 `/scoped-models` 移出这些模型。这个入口只管理 `/provider` 保存的连接，其他已打开的 Codey 实例重启后才会应用变更。

如果你的网关是 LiteLLM，OpenAI 协议通常填 `https://gateway.example.org/v1`，Anthropic Messages 通常填 `https://gateway.example.org`。模型 ID 填网关给出的别名。自定义连接的浏览器 OAuth 暂未开放。macOS Seatbelt 会话重新启动时可从可信宿主目录读取已保存的连接，向导仍在普通 Codey 中使用。

### 为现有模型配置推理档位

在普通 Codey 运行 `/provider`，依次选择 **Configure model reasoning**、已保存的连接和模型。只勾选网关确认支持的档位，例如 `low` 和 `high`，按界面底部的完成键并确认保存。然后用 `/model` 选中该模型，再用 `/thinking` 选档位。取消全部勾选并保存可以清除这个模型的配置。

OpenAI Responses 发送 `reasoning.effort`，可选 `minimal`、`low`、`medium`、`high`、`xhigh`、`max`。支持 OpenAI 格式的 Chat Completions 网关可配置 `low`、`medium`、`high`，使用 `reasoning_effort`。Anthropic Messages 的推理预算使用另一套参数，此菜单暂不支持。Codey 按模型保存支持档位，模型别名或目录结果不会自动开启推理。选 `off` 时请求省略档位，由网关决定默认行为。

更换协议或 Base URL 后，要为新路由重新选择支持的档位。其他正在运行的 Codey 或 T3 连接需重启以加载这份配置。普通 RPC 沿用 Pi 的档位回退规则，沙箱 RPC 会明确拒绝不支持的档位。

### 读取和调整模型上下文与输出上限

在普通 Codey 的 `/provider` 中选择 **Configure model limits**，选已保存的连接与模型。添加或编辑连接时，选好模型后也可以进入此菜单。每一项会显示当前值及来源，优先使用手动值、网关明确值、随版本附带的 Models.dev 目录。仍查不到时，上下文和输出使用兼容默认值 32,000 和 4,096。

**Read gateway limits** 会用当前连接查看目录，缺项时尝试同一 Base URL 下的 `/model/info`。它使用完整路由 ID 匹配，读取语义明确的 `context_window`、`context_length`、`max_input_tokens`、`max_output_tokens`，以及 Anthropic 模型目录的 `max_tokens` 等已知字段。总上下文、独立输入上限和输出上限分别记录。独立输入上限供查看，不参与当前 Pi 的请求预算计算，也不与输出相加。 [OpenAI 模型列表](https://developers.openai.com/api/reference/go/resources/models/methods/list) · [Anthropic 模型目录](https://platform.claude.com/docs/en/api/models/list) · [LiteLLM 模型管理](https://docs.litellm.ai/docs/proxy/model_management)

Models.dev 补全只匹配完整的规范 ID，例如 `openai/gpt-6.2-sol`。简称 `gpt-6.2-sol`、网关自定义别名或不同供应商下的同名模型不会借用这条记录。现有配置在启动时即能使用随版本附带的目录，不需要重建或联网。保存上限时会记录目录版本。Models.dev 不接收网关凭据、模型请求或聊天内容。 [Models.dev](https://models.dev/)

用 **Edit context window**、**Edit output limit** 和 **Edit input limit** 分别填写整数，清空对应输入可恢复自动。重新读取目录会保留手动值。确认保存后，其他已运行的 Codey、RPC 或 ACP 会话可通过重新启动使用新值。输出还受当前可用上下文约束，接近窗口时请求预算可能低于所填的上限。沙箱 RPC 和 ACP 沿用现有的上下文压缩设置。

### 局域网 LiteLLM 使用 HTTP

在向导里填写如 `http://192.168.1.20:4000/v1` 或 `http://nas.local:4000/v1`。首次使用时会显示完整地址并请你确认。确认后，API key、提示词、代码和响应会以明文传输。直接选择 **Discover via the model catalog** 即可获取模型列表，保存后可正常推理。换主机、端口或 Base URL 路径需要重新确认。取消确认不会发送请求或保存变更。

HTTP 支持标准 RFC1918 私网 IPv4、IPv6 ULA、回环和普通主机名，包括 `nas`。每次建立连接时，主机名的所有解析结果都必须位于允许的内网或回环范围。混有公网地址、链路本地、CGNAT、组播和混淆 IP 写法都会被拒绝。连接直接拨号并保留原 Host，无代理或重定向。

## 手动配置自定义网关

将下面的示例合并进 `~/.codey/agent/models.json` 的 `providers` 对象，保留原有条目。为每一条连接选择全新的 provider ID，避免覆盖内置服务商。配置自定义网关时使用它自己的密钥。示例域名和模型名是占位符。

```json
{
  "providers": {
    "litellm-chat": {
      "baseUrl": "https://gateway.example.org/v1",
      "api": "openai-completions",
      "apiKey": "${CODEY_GATEWAY_KEY}",
      "models": [{ "id": "coding-assistant" }]
    },
    "litellm-messages": {
      "baseUrl": "https://gateway.example.org",
      "api": "anthropic-messages",
      "apiKey": "${CODEY_GATEWAY_KEY}",
      "models": [{ "id": "coding-assistant" }]
    }
  }
}
```

只添加你实际需要的协议。OpenAI 兼容 Chat Completions 示例的完整请求路径是 `/v1/chat/completions`。Anthropic Messages 客户端会追加 `/v1/messages`，所以示例 Base URL 不带 `/v1`。如果管理员给的网关有前缀，保留前缀。`models[].id` 要填网关接受的别名，LiteLLM 通常是管理员配置的 `model_name`。使用已知且证书有效的 HTTPS 端点。从自己的密钥管理器为启动 Codey 的环境提供 `CODEY_GATEWAY_KEY`，JSON 中保留变量引用。 [LiteLLM 客户端配置](https://docs.litellm.ai/docs/proxy/client_setup/overview) · [LiteLLM Messages](https://docs.litellm.ai/docs/anthropic_unified/) · [Pi 模型配置字段](../../packages/coding-agent/docs/models-configuration.md)

关闭并重启 Codey，在 `/model` 中选 `litellm-chat/coding-assistant` 或 `litellm-messages/coding-assistant`。普通选择只影响当前会话。要设为今后新会话的默认模型，请用选择器底部 `set as default` 显示的快捷键。也可以在 `~/.codey/agent/settings.json` 合并以下字段，或用 `codey --provider litellm-chat --model coding-assistant` 为本次启动指定模型。

```json
{
  "defaultProvider": "litellm-chat",
  "defaultModel": "coding-assistant"
}
```

- **`No models available`**：检查 JSON 语法、配置目录、model ID 和启动环境里是否已设置变量。macOS 沙箱应先退出，修正普通 Codey 的配置再重开。
- **`401` 或 `403`**：确认用的是网关密钥，并允许访问所选模型。
- **`404`**：核对 Base URL、协议及别名。不要把完整请求路径填成 Base URL。
- **TLS 错误**：核对证书链和主机名。MCP 专用证书设置只适用于 MCP 服务。 [MCP 证书](MCP.md)

## ChatGPT 登录模型的速度

在 Y3 的 Codey 模型面板中，部分 `openai-codex` 模型可选 **Standard**、**Fast** 和 **Ultrafast**。速度和思考档位独立。Standard 省略速度参数。Fast 与 Ultrafast 可能使用更多 ChatGPT 额度，菜单里的选项只表示该模型有公开支持，账号、组织和地区资格由服务端决定。回复旁的提示会区分后端确认、降档和未确认；拒绝不会重试成 Standard。

此功能只用于原生 ChatGPT OAuth 和 Codey 的默认 Codex 服务地址。OpenAI API Key、自定义网关和 Auto 的 Supervised 回退继续用原有行为。可在普通 Codey 终端用 `/codey-service-tier priority` 或 `/codey-service-tier ultrafast` 请求下一轮速度，用 `/codey-service-tier default` 清除已选档位。

[OpenAI 的 Codex 速度和账号资格说明](https://developers.openai.com/codex/agent-configuration/speed)
