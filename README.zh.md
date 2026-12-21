# DeepSeek Harness

[English](README.md) | 中文

DeepSeek Harness（`dsh`）是由 [DeepSeek AI](https://deepseek.com) 开发的开源 agent harness（智能体框架）。

它构建于**一切皆插件**的架构之上，由 [Cordis](https://github.com/cordiverse/cordis) 驱动，其设计参见论文 [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512)。

文档：[https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## 本仓库二次开发增强特性

本仓库基于上游 `deepseek-ai/deepseek-harness`（`0.2.3-alpha.4`）深度扩展了多 Harness 协同、富文档编辑与 Agent 治理能力：

- **多 Harness 协同与审查工作台**：统一驱动 Antigravity、Codex、Claude Code 与 DSH Native；提供多列对比竞技场（`ui-arena`）、自动 Git Worktree 隔离通道与右侧边栏多行区间 Diff 批注合并（`ui-worktree-review`）。
- **纯前端 Office 查看/批注/编辑插件（`office-editor-kit` & `ui-office-editor`）**：零 Docker 离线开箱即用，无缝接管右侧边栏 `.docx` / `.pptx` / `.xlsx` 预览，支持简单编辑、原生 Office 批注读写、原子版本校验写回，以及一键将批注发送给当前 Agent 协同修改。
- **Agent 治理与安全控制面（设置 → 插件 → Agent 治理，`ui-agent-governance`）**：
  - **声明式 ExecPolicy + AI Guardian（`dsh-exec-policy`）**：支持命令前缀、路径 Glob、网络主机规则与分层持久化，提供可选 AI Guardian 自动风险评估及人工放行覆盖。
  - **外部生命周期 Hooks（`dsh-hooks`）**：兼容 Claude Code / Codex 的 JSON stdin/stdout 契约与退出码拦截，内置工作区 `.dsh/hooks.json` SHA-256 指纹信任机制。
  - **Plan Mode 硬工具门禁（`dsh-plan-mode`）**：规划阶段拦截写入类工具，支持 `enter_plan_mode` 与 `.dsh/plans/<sessionId>.md` 持久化计划文件。
- **可开关跨会话记忆与上下文经济**：
  - **跨会话 Memory 系统（`dsh-memory`）**：支持全局与单项目随时**开启/关闭**（关闭后零提示词注入、零后台提取、零写盘）；开启时融合可读 `MEMORY.md` 索引与 SQLite Lease/Watermark 两阶段提炼及引用溯源。
  - **主会话 Turn 检查点与 Rewind（`dsh-session-rewind`）**：基于隐藏 Git Ref 的按轮次文件回滚（带安全备份）及带脏检查守卫的 `enter_worktree` / `exit_worktree`。
  - **统一延迟 `ToolSearch`（`dsh-tool-search`）与压缩后文件回填（`compaction-basic`）**：按需检索激活工具保护 Prompt Cache，压缩后自动回填近期编辑文件并触发 `PreCompact` Hook。
- **持久化、生态迁移与工具集**：分域 SQLite 会话目录/增量 JSONL 投影与 Goal 预算验收（`dsh-session-catalog-sqlite`）、本机 Claude Code / Codex 一键脱敏导入器（`dsh-external-agent-importer`）、LaTeX 工作区（`ui-latex`）、Skill 管理与 Token 用量统计（`ui-usage`）。

## 开发者预览

DeepSeek Harness 处于 _开发者预览_ 阶段，正在快速迭代。**未来将出现破坏兼容性的变更。**

运行本项目前，请阅读[安全说明](SAFETY.zh.md)。

<a id="run"></a>

## 运行

### 通过 `npm` 运行

安装 `Node.js`，然后运行：

```sh
npx @deepseek-ai/dsh web
```

该命令默认会在 `http://127.0.0.1:3080` 启动 Web UI，本机启动时还会用默认浏览器打开页面。通过 SSH 启动时只打印宿主机 URL，因为本地转发地址由 SSH 客户端或编辑器持有。传入 `--no-open` 可仅运行服务器而不打开浏览器。详见 [Web UI 指南](docs/user/guide/index.zh.md)。

<a id="run-from-source"></a>

### 从源码运行

如需从仓库源码运行：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` 会准备仓库产物。`pnpm dsh web` 会直接使用这些已构建产物，不会重新构建。

## 社区与支持

- 通过 [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions) 提交反馈或 bug 报告。
- 为你的插件仓库添加 [`dsh-plugin`](https://github.com/topics/dsh-plugin) 话题，便于被发现。
- 欢迎加入 DeepSeek Harness 企微群！扫描下方二维码填写入群问卷，小助手会定期发送入群邀请。

<table>
  <thead>
    <tr>
      <th align="center">入群问卷</th>
      <th align="center">微信公众号</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><a href="https://trtgsjkv6r.feishu.cn/share/base/form/shrcnIt5twSVdLGD52KJBckGCgg"><img src="https://cdn.deepseek.com/harness/readme/community-wecom-survey.png" alt="DeepSeek Harness 入群问卷二维码" width="180" height="180"></a></td>
      <td align="center"><img src="https://cdn.deepseek.com/harness/readme/community-wechat-official-account.png" alt="DeepSeek Harness 团队微信公众号二维码" width="180" height="180"></td>
    </tr>
  </tbody>
</table>

## 参与贡献

参见 [CONTRIBUTING.md](CONTRIBUTING.zh.md)。

## 开发

请先阅读[开发指南](docs/development.zh.md)与[架构文档](docs/architecture.zh.md)。

`pnpm run dev:web` 会在一个终端里完成构建、启动，并在源码修改时重建 client bundle；`make help` 列出 Web 与 Desktop 对应的 Make target。完整表格见开发指南的「应用命令」一节。

面向 agent：请遵循 [AGENTS.md](AGENTS.md)。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
