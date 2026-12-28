# 官网正式版本同步

普通 PR 仅运行轻量官网同步单测及仓库常规 CI/兼容性验证。五平台正式安装包构建、安装验收与 publish 仅在推送 `codey-vMAJOR.MINOR.PATCH` 正式标签时运行；合入 main 不触发这套打包矩阵，手动 sync-only 也不重新构建。

Codey Release Packages 的 publish job 发布五个平台包、两份安装器和 SHA256SUMS 后，sync-website job 读取 GitHub 当前 latest 正式发布及该 tag 内版本、Pi package、CHANGELOG。从同一个不可变 tag 读取全部已发布 CHANGELOG 版本段落（不包含撰写说明），校验最新版本、降序唯一历史与 SHA-256。使用 GitHub Contents API 的文件 SHA 原子更新 yaoshining/codey-website/main 的 public/version.json（仍仅这一个文件，同时包含版本与全部 release notes），拒绝回退、缺失既有历史或在后续版改写任意已发布日志正文，重复运行无改动时不提交。EdgeOne 监听 main 的推送自动重新构建。

配置 Actions Secret `CODEY_WEBSITE_SYNC_TOKEN`：细粒度 GitHub Token，仅选中 codey-website 仓库，Contents: Read and write（Metadata: Read）；不要用全账号权限。官网必须允许该凭据更新 main，须先合入支持 version.json 的官网变更。在 EdgeOne 项目 Production 中确认 main 的 Auto Deploy 开启。CI 以静态公网 version.json 精确版本及 changelog 摘要、no-store 响应头、install 页面版本/安装链接以及 releases 页面对应摘要和全部版本条目为成功判据。官网先升级；旧清单缺 changelog 时手动 sync-only 可无新发布迁移。正式发布包上传完成后才执行这一 job。

如发布已成功、网站同步失败，使用 Actions → Codey Release Packages → Run workflow，选择 main 并勾选 sync_website_only；该模式不会重跑构建/包发布。若清单已存在且网站仍未更新，先检查 EdgeOne 构建部署失败，必要时在 EdgeOne 控制台重试对应 main 部署；不要人工修改为旧版本或重发 release。

本地只读验证：`node codey/sync-website-version.mjs --preview`；单元测试：`node --test codey/test/sync-website-version.test.mjs`。
