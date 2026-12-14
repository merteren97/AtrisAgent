<div align="center">
  <img src="apps/desktop/public/logo.svg" alt="AtrisAgent" width="112" height="112" />
  <h1>AtrisAgent</h1>
  <p><strong>A local-first, mission-driven desktop workspace for supervised AI agents.</strong></p>
  <p>Plan · orchestrate · isolate · review · apply</p>
  <p>
    <a href="README.md"><strong>English</strong></a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="https://agent.atrishub.com">Website</a> ·
    <a href="https://atrishub.com">AtrisHub</a>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-5D7DF2.svg" alt="Apache License 2.0" /></a>
    <img src="https://img.shields.io/badge/status-Developer%20Preview%200.2.0-A9B8D0.svg" alt="Developer Preview 0.2.0" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20Tauri%202-0078D4.svg" alt="Windows | Tauri 2" />
    <a href="apps/mobile/README.md"><img src="https://img.shields.io/badge/mobile-iOS%20%26%20Android%20Companion-34A853.svg" alt="Mobile Companion" /></a>
    <img src="https://img.shields.io/badge/i18n-EN%20%7C%20TR-7C5CFF.svg" alt="EN | TR" />
  </p>
  <br />
  <img src=".github/assets/screenshots/desktop-workspace-dark.png" alt="AtrisAgent Orchestrator Split View with Live DAG and Scoped Chat" width="100%" />
</div>

## What is AtrisAgent?

AtrisAgent is an open-source, local-first desktop development workspace that coordinates official AI coding CLIs—**Codex CLI**, **Claude Code**, **Antigravity CLI**, and **OpenCode**—alongside **OpenAI-compatible local and custom API endpoints** (Ollama, LM Studio, vLLM, SGLang, OpenRouter, OpenAI, DeepSeek, Groq) on your own machine.

Instead of juggling disconnected terminal tabs, AtrisAgent gives you three integrated ways to work:
1. **Orchestrator V4** — turn a goal into a live delegation DAG with isolated Git worktrees or managed mirrors, `TaskBrief` write-scope guards, `Candidate` mode, Quality & Merge Gates, and deterministic apply/rollback.
2. **Manual Cross-CLI Swarm** — run side-by-side agent sessions across different CLIs and local models with `@` mention routing, `/` commands, urgent live steering, and `@coordinator` swarm summaries.
3. **Living Planning Workspace** — author structured boards, Markdown documents, and research files with `.history/` snapshot recovery, `atris_workspace` MCP tools, private email-based AtrisHub plan sharing, and one-click **"Put plan to work"** handoff.

AtrisAgent is **not** a model provider. It is a local orchestration, isolation, and supervision layer built on top of the tools and accounts you already control.

> **Developer Preview 0.2.0:** Windows MSI/NSIS packaging and the local runtime sidecar flow are implemented. Installer signing, updater key finalization, clean-machine acceptance testing, and full production release automation remain in progress. Supported AI CLIs must be installed separately and authenticated through their official flows.

---

## Visual Tour

<table>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/desktop-workspace-dark.png">
        <img src=".github/assets/screenshots/desktop-workspace-dark.png" alt="Orchestrator Split View" />
      </a>
      <br />
      <strong>Orchestrator Split View</strong><br />
      <sub>Live schematic DAG paired with the scoped chat inspector and multi-CLI status bar.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/orchestrator-graph.png">
        <img src=".github/assets/screenshots/orchestrator-graph.png" alt="Orchestrator V4 Canvas DAG" />
      </a>
      <br />
      <strong>Orchestrator V4 Canvas DAG</strong><br />
      <sub>Switch between <code>DAG</code>, <code>Timeline</code>, and <code>Pipeline</code> views with <code>Chat / Split / Canvas</code> presets.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/manual-swarm.png">
        <img src=".github/assets/screenshots/manual-swarm.png" alt="Manual Cross-CLI Workspace" />
      </a>
      <br />
      <strong>Manual Cross-CLI Workspace</strong><br />
      <sub>Route sessions across 6 providers with per-agent model and reasoning-effort selection.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/planning-board.png">
        <img src=".github/assets/screenshots/planning-board.png" alt="Living Planning Workspace" />
      </a>
      <br />
      <strong>Living Planning Workspace</strong><br />
      <sub>Structured Board, Document, Research Files, <code>.history/</code> recovery, and one-click handoff.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/runtimes-accounts.png">
        <img src=".github/assets/screenshots/runtimes-accounts.png" alt="Runtimes & Accounts" />
      </a>
      <br />
      <strong>Runtimes &amp; Accounts</strong><br />
      <sub>Manage Codex, Claude Code, Antigravity, OpenCode, and Local LLM / Custom API endpoints.</sub>
    </td>
    <td width="50%" align="center">
      <a href=".github/assets/screenshots/workspace-overview-light.png">
        <img src=".github/assets/screenshots/workspace-overview-light.png" alt="Light Theme Workspace Overview" />
      </a>
      <br />
      <strong>Light Theme Workspace Overview</strong><br />
      <sub>Full Dark &amp; Light themes with palette options across Manual, Orchestrator, and Planning.</sub>
    </td>
  </tr>
</table>

---

## Core Workflows & Capabilities

### 1. Orchestrator V4 & Live Graph UI
- **Dynamic delegation DAG** — `OrchestratorV3` and `control-plane-router` coordinate `agent_spawn`, `agent_send_message`, `agent_steer`, `agent_list_models`, and `agent_get_context` across specialized roles (`Orchestrator`, `Builder`, `Reviewer`, `Researcher`, `QA`).
- **Live visualization** — inspect execution in `DAG`, `Timeline` (`swimlane`), or `Pipeline` views with `Chat`, `Split`, and `Canvas` layout presets, plus a scoped chat inspector per node.
- **TaskBrief & write-scope guards** — `TaskBriefCompiler` and `TaskBriefValidator` enforce `allowedPaths`, `nonGoals`, and `acceptanceCriteria`, blocking `raw_prompt_clone` and `overlapping_write_scope` conflicts before workers run.
- **Isolation, Candidate mode & Merge Gates** — execute Builders in isolated Git worktrees or non-Git managed mirrors with checkpoints. Run two isolated implementations in **Candidate mode**, validate via Quality & Merge Gates, and apply deterministically with pre-merge checkpoints, `git merge --abort` conflict protection, and rollback.

### 2. Manual Cross-CLI Swarm
- **Cross-CLI coordination** — run side-by-side agents across different CLIs and local LLMs in one workspace.
- **`@` mention & `/` command routing** — target specific agents or integrations directly from the composer.
- **Live urgent steering & queues** — deliver follow-ups with `auto | queue | steer` modes, inspect queued messages, and toggle live auto-approve for OpenCode sessions.
- **Swarm summaries & read approvals** — agents post `[done]`, `[failed]`, `[question]`, and `[approval_declined]` updates to `@coordinator`, with revocable session read approvals for shared context.

### 3. Living Planning Workspace
- **Board, Document & Files** — structure initiatives as status-tracked board sections, Markdown documents, and attached research files.
- **Snapshot recovery & isolation** — automatic `.history/` snapshots, diff inspection, repair tools, and corrupt-node isolation keep plans resilient.
- **Planning MCP (`atris_workspace`)** — agents read and patch plans/boards safely via `workspace_get_rules`, `plan_read`, `plan_patch`, `board_read`, `board_edit`, `plan_history_list`, and `plan_repair`.
- **Plan sharing & execution handoff** — share plans privately by email through AtrisHub (`Shared with me` library, coalesced updates, living execution history) and launch work with one-click **"Put plan to work"** into Manual or Orchestrator.

### 4. External MCP Bridge
- **Connect external AI clients** — expose Manual Chat, Planning, or Orchestrator over a local authenticated MCP endpoint or an optional temporary **Cloudflare Quick Tunnel**.
- **Explicit trust controls** — PKCE flow, desktop approval prompts, scoped permissions (`read | edit | build | delegate`), revocable session read grants, and structured `session_list` / `session_tools` / `session_call` / `worker_next` / `worker_complete` endpoints.

### 5. Mobile Companion & E2E Encrypted Relay
- **Tauri 2 iOS & Android companion** — pair with your desktop via QR code or pairing code over a blind WSS relay using `HKDF-SHA256` and `AES-256-GCM` end-to-end encryption.
- **Remote supervision** — monitor live workspace activity, create Manual, Orchestrator Mission, or Planning conversations, inspect Planning boards and Mission graphs, and view Swarm & Changes sheets. See [`apps/mobile/README.md`](apps/mobile/README.md) and [`services/mobile-relay/README.md`](services/mobile-relay/README.md).

### 6. Desktop Craft & Localization
- **Full EN / TR localization** — complete English and Turkish interface across settings, chat, manual swarm, orchestrator, and planning.
- **Themes, Inbox & Developer Mode** — Dark and Light themes with color palettes, a cross-workspace **Global Inbox**, a **Developer Mode** console for raw runtime/event inspection, native **Mermaid** diagram rendering, and a multi-webview **`LinkBrowser`**.

---

## Supported Runtimes & Local LLMs

| Runtime | Integration | Authentication | Model Discovery |
| --- | --- | --- | --- |
| **Codex CLI** | App Server RPC + `codex exec --json` | Official `codex login` | Live App Server `model/list` |
| **Claude Code** | Headless `--output-format stream-json` | Official `claude auth` | CLI / model-alias capability probe |
| **Antigravity CLI** | `agy` CLI headless structured stream | OS keyring / official browser login | Live `agy models` probe with documented fallback |
| **OpenCode (v2)** | Local HTTP server + SSE | `/provider/auth` & `/auth/:id` | Account-scoped `/config/providers` & `/models` |
| **Local & Custom API** | OpenAI-compatible HTTP adapter (9 presets: `Ollama`, `LM Studio`, `vLLM`, `SGLang`, `OpenRouter`, `OpenAI`, `DeepSeek`, `Groq`, `Custom`) | `local_endpoint` or `api_key` | `GET <endpoint>/models` + Ollama `/api/tags` fallback |

If a model is unavailable or the connected account lacks access, that route is marked non-runnable.

---

## Architecture & Security

```mermaid
flowchart LR
    U["Developer (Desktop)"] --> D["AtrisAgent Desktop (Tauri 2 + React 19)"]
    M["Mobile Companion (iOS / Android)"] <-->|"E2E Encrypted (HKDF-SHA256 + AES-256-GCM)"| R["Blind WSS Mobile Relay"]
    R <--> D
    D -->|"127.0.0.1 + X-Atris-Runtime-Token"| G["Local API Gateway (Express + WS + SSE)"]
    G --> O["Orchestrator V4 & Runtime Host"]
    O --> W["Git Worktrees / Managed Mirrors & Checkpoints"]
    O --> C["Codex · Claude · Antigravity · OpenCode · Local LLMs"]
    E["External MCP Clients (Local / Quick Tunnel)"] -->|"PKCE + Scoped Grants"| G
    G --> H["AtrisHub (Sign-in, Entitlements & Private Plan Sharing)"]
```

### Local-First & Security Boundaries
- **Loopback isolation** — the local gateway binds exclusively to `127.0.0.1`. Packaged sidecars require the `X-Atris-Runtime-Token` header (never query params), verified with SHA-256 and `timingSafeEqual`.
- **OS-native credential protection** — remembered AtrisHub sessions are stored via **Windows DPAPI** or the native OS keyring (`session:atris-token` and `session:mobile-host-v1`), never in `localStorage`.
- **CLI-delegated provider auth** — provider API keys and refresh tokens are never sent to AtrisHub; spawned CLI environments strip `ATRIS_*` tokens.
- **Two-layer secret redaction** — both `LocalEventBus` (non-mutating clone) and `api-gateway` apply linear-time redaction before logs or SQLite events persist.
- **Least-privilege policy engine** — `ActionBroker` and `PolicyEngine` enforce `realpathSync.native` path containment and block shell chaining/subshells regardless of runtime selection.

Report security vulnerabilities privately via [SECURITY.md](SECURITY.md).

---

## Getting Started

### Prerequisites
- **Node.js 22 LTS** (`.nvmrc` pins `22`; `better-sqlite3` ABI must match Node 22 and cannot build on Node 26)
- **npm 10+**
- **Rust** stable toolchain (`edition 2021`)
- **Git 2.40+**
- **Windows:** WebView2 and Microsoft C++ Build Tools (MSVC)
- At least one supported runtime: Codex CLI, Claude Code, Antigravity CLI, OpenCode, or an OpenAI-compatible local/API endpoint (e.g. Ollama)

### Install & Run

```bash
git clone https://github.com/merteren97/AtrisAgent.git
cd AtrisAgent
npm ci
```

If you switch Node versions after installing, rebuild the native SQLite addon under Node 22:

```bash
npm rebuild better-sqlite3
```

Optional local configuration (never commit real credentials):

```bash
cp .env.example .env        # PowerShell: Copy-Item .env.example .env
```

Verify your toolchain and launch the desktop stack:

```bash
npm run preflight           # Check Node 22, better-sqlite3 ABI, Git, Cargo, and CLIs
npm run tauri:dev           # Start Local API Gateway + Vite (1420) + Tauri Desktop
```

To run the web UI and local gateway without the Tauri shell:

```bash
npm run dev:all
```

---

## Useful Commands

```bash
npm run preflight            # Machine, CLI, and toolchain checks
npm run tauri:dev            # Local gateway + Vite + Tauri desktop
npm run dev:all              # Gateway (3001) + Vite without Tauri
npm run typecheck            # TypeScript checks (tsc -b + desktop)
npm test                     # Workspace test suites (--if-present)
npm run check                # Typecheck + tests + desktop build
npm run build:landing        # Build static landing & public-server
npm run tauri:build:windows  # Package Windows NSIS/MSI installers
npm run clean                # Remove dist/, *.tsbuildinfo, and stale generated files
```

For mobile and relay setup, tests, and signing workflows, see [`apps/mobile/README.md`](apps/mobile/README.md) and [`services/mobile-relay/README.md`](services/mobile-relay/README.md).

---

## Monorepo Map (17 Workspaces)

| Workspace | Package | Responsibility |
| --- | --- | --- |
| `apps/desktop` | `@atris-agent-code/desktop` | React 19 + Vite 6 + Tailwind v4 + Zustand 5 UI & Tauri 2 Rust shell |
| `apps/mobile` | `@atris-agent-code/mobile` | Tauri 2 Mobile companion (iOS & Android) + Playwright E2E |
| `apps/landing` | `@atris-agent-code/landing` | Next.js 16 static export product & download site |
| `packages/event-schema` | `@atris-agent-code/event-schema` | Canonical `AgentEvent` union contracts |
| `packages/domain` | `@atris-agent-code/domain` | Domain types, route/profile/policy normalizers, `RuntimeAdapter` |
| `packages/event-bus` | `@atris-agent-code/event-bus` | `LocalEventBus`, `BoundedEventQueue`, secret redaction, runtime bridges |
| `packages/database` | `@atris-agent-code/database` | Drizzle SQLite schema, migrations, and project memory schema |
| `packages/remote` | `@atris-agent-code/remote` | E2E encrypted WS RPC (`HKDF-SHA256` + `AES-256-GCM`) for mobile |
| `services/api-gateway` | `@atris-agent-code/api-gateway` | Loopback Express + WS + SSE gateway, MCP bridge, AtrisHub proxy |
| `services/orchestration-core` | `@atris-agent-code/orchestration-core` | `OrchestratorV3`, DAG repair, worker pool, quality/candidate gates, memory |
| `services/runtime-host` | `@atris-agent-code/runtime-host` | `RuntimeHostV3`, CLI & OpenAI-compatible adapters, model catalogs |
| `services/workspace-manager` | `@atris-agent-code/workspace-manager` | SQLite CRUD, Git worktrees / managed mirrors, `CheckpointManager` |
| `services/merge-coordinator` | `@atris-agent-code/merge-coordinator` | Deterministic apply, pre-merge checkpoints, conflict abort, rollback |
| `services/policy-engine` | `@atris-agent-code/policy-engine` | Trust profiles (`ask`/`review`/`auto`), `ActionBroker`, path/command guards |
| `services/coordination-mcp` | `@atris-agent-code/coordination-mcp` | Agent tree/capacity/mailboxes, `ResourceLeaseManager`, control-plane bridge |
| `services/mobile-relay` | `@atris-agent-code/mobile-relay` | Blind WSS relay (`127.0.0.1:3015`, `/remote/v1/ws`) |
| `services/public-server` | `@atris-agent-code/public-server` | Serves `apps/landing` static export + verified GitHub release proxy |

---

## Documentation

- [Security Policy](SECURITY.md)
- [Contributing Guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Mobile Companion Guide](apps/mobile/README.md)
- [Mobile Relay Guide](services/mobile-relay/README.md)

---

## Contributing & License

Issues and focused pull requests are welcome. Keep changes scoped, preserve the local-first and approval-first boundaries, and include regression coverage when modifying runtime execution, authentication, workspace isolation, apply/rollback behavior, or release handling. See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

AtrisAgent is open-source software licensed under the **Apache License 2.0**. See [`LICENSE`](LICENSE) for the full license text. The Apache License covers the source code and does not grant trademark rights to the AtrisAgent, AtrisHub, or other Atris names, logos, or brand identifiers.
