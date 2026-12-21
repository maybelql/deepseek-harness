# DeepSeek Harness

English | [中文](README.zh.md)

DeepSeek Harness (`dsh`) is an open-source agent harness developed by [DeepSeek AI](https://deepseek.com).

It is built on an **everything-is-a-plugin** architecture and powered by [Cordis](https://github.com/cordiverse/cordis), whose design is described in [_A Programming Paradigm for Spatiotemporal Composability_](https://arxiv.org/abs/2608.25512).

Documentation: [https://deepseek-harness.github.io/deepseek-harness/](https://deepseek-harness.github.io/deepseek-harness/)

## Fork Enhancements

This repository builds on upstream `deepseek-ai/deepseek-harness` (`0.2.3-alpha.4`) with additional workspace, governance, and multi-harness plugins:

- **Multi-Harness Orchestration & Review**: Unified driver for Antigravity, Codex, Claude Code, and DSH Native; multi-column Arena comparison (`ui-arena`), isolated Git worktree lanes, and right-sidebar line-range diff review & merge (`ui-worktree-review`).
- **Pure-Frontend Office Suite (`office-editor-kit` & `ui-office-editor`)**: Offline, zero-Docker viewing, simple editing, native `.docx` / `.pptx` / `.xlsx` comment read/write, atomic version-checked save-back, and one-click comment handoff to the active Agent.
- **Agent Governance & Safety (`ui-agent-governance`)**:
  - **ExecPolicy & AI Guardian (`dsh-exec-policy`)**: Declarative command-prefix, path-glob, and network-host rules with layered persistence and optional AI Guardian risk review + manual override.
  - **External Lifecycle Hooks (`dsh-hooks`)**: Claude Code / Codex-compatible JSON stdin/stdout hooks with SHA-256 workspace trust vetting.
  - **Plan Mode Hard Gate (`dsh-plan-mode`)**: Mutating-tool enforcement in Plan Mode, `enter_plan_mode`, and persistent `.dsh/plans/<sessionId>.md` artifacts.
- **Toggleable Cross-Session Memory & Context Economy**:
  - **Cross-Session Memory (`dsh-memory`)**: Global and per-project ON/OFF switch (zero injection/writes when disabled), Markdown `MEMORY.md` index, and SQLite two-phase extraction with citations.
  - **Main-Session Turn Checkpoints & Rewind (`dsh-session-rewind`)**: Hidden Git ref turn snapshots, safe working-tree rewind, and dirty-guarded `enter_worktree` / `exit_worktree`.
  - **Unified `ToolSearch` (`dsh-tool-search`) & Post-Compact Rehydration (`compaction-basic`)**: On-demand deferred tool activation and active-file restoration after compaction.
- **Persistence, Workspace & Migration**: Split-domain SQLite session catalog + incremental JSONL projection + Goal budgets (`dsh-session-catalog-sqlite`), one-click local Claude Code / Codex config importer with secret redaction (`dsh-external-agent-importer`), LaTeX workspace (`ui-latex`), Skill Manager, and Usage Analytics (`ui-usage`).

## Developer preview

DeepSeek Harness is in _developer preview_ and iterating rapidly. **THERE WILL BE COMPATIBILITY-BREAKING CHANGES.**

Review the [safety notice](SAFETY.md) before running the project.

## Run

### Run from `npm`

Install `Node.js`, then run:

```sh
npx @deepseek-ai/dsh web
```

The command starts the Web UI at `http://127.0.0.1:3080` by default and opens it in the default browser for a local launch. An SSH launch only prints the host URL because the SSH client or editor owns the local forwarded address. Pass `--no-open` to run the server without opening a browser. See [Web UI guide](docs/user/guide/index.md).

### Run from source

To run from a repository checkout:

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
pnpm dsh web
```

`pnpm run build` prepares the repository artifacts. `pnpm dsh web` uses those built artifacts without rebuilding.

## Community and support

- Submit feedback or bug reports through [GitHub Discussions](https://github.com/deepseek-ai/deepseek-harness/discussions).
- Add the [`dsh-plugin`](https://github.com/topics/dsh-plugin) topic to your plugin repository for discoverability.
- Join <a href="https://discord.gg/4MrtZUhpxg">DeepSeek Harness Discord community</a>.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Development

Start with the [development guide](docs/development.md) and [architecture documentation](docs/architecture.md).

`pnpm run dev:web` builds, serves, and rebuilds client bundles on source edits in one terminal, and `make help` lists the matching Make targets for Web and Desktop; the guide's application commands section owns the full table.

For agents, follow [AGENTS.md](AGENTS.md).

## Citation

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## License

[MIT](LICENSE)

Third-party dependencies and their licenses are disclosed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
