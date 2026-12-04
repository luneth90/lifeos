<p align="center">
  <img src="./assets/logo.svg" alt="LifeOS" width="480" />
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/lifeos"><img src="https://img.shields.io/npm/v/lifeos" alt="npm version" align="middle" /></a>
  <a href="https://www.npmjs.com/package/lifeos"><img src="https://img.shields.io/npm/dm/lifeos" alt="npm downloads" align="middle" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/luneth90/lifeos" alt="MIT License" align="middle" /></a>
  <a href="https://github.com/luneth90/lifeos/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/luneth90/lifeos/ci.yml?branch=main&label=CI" alt="CI" align="middle" /></a>
  <a href="https://codecov.io/gh/luneth90/lifeos"><img src="https://img.shields.io/codecov/c/github/luneth90/lifeos" alt="code coverage" align="middle" /></a>
  <a href="https://github.com/luneth90/lifeos/actions/workflows/release.yml"><img src="https://img.shields.io/github/actions/workflow/status/luneth90/lifeos/release.yml?label=Release" alt="Release" align="middle" /></a>
  <a href="https://github.com/luneth90/lifeos"><img src="https://img.shields.io/github/last-commit/luneth90/lifeos" alt="last commit" align="middle" /></a>
</p>

<p align="center">
  <big><a href="./README.md">中文</a> | English</big>
</p>

LifeOS is an agent-native knowledge system that runs on top of Obsidian: Obsidian hosts a plain-Markdown knowledge base (local, portable, lock-in free), agents provide skills, prompts, and the MCP execution engine, and LifeOS binds them into a complete capture → research → learn → review → archive loop. Agent tools may change, but your memory and context do not have to start over: rules, decisions, and preferences live in your workspace and keep working across agents and sessions.

### Learning Dashboard

`Dashboard.md` is the learning status homepage: mastery KPI cards, a monthly activity heatmap, the knowledge lifecycle and forgetting curve, plus due-review notes and active-project lists. It requires the [Dataview](https://github.com/blacksmithgu/obsidian-dataview) plugin with **Enable JavaScript Queries** enabled (Settings → Community plugins → Dataview gear icon → General group); without it the dynamic blocks do not render and only the two Dataview tables remain.

<p align="center">
  <img src="./assets/lifeos-dashboard.png" alt="LifeOS Learning Dashboard" width="720" />
</p>

> Full workflow overview: inspiration → research → learning → review → archive, with the memory system spanning the entire journey.

<p align="center">
  <img src="./assets/lifeos-workflow.en.svg" alt="LifeOS Learning Workflow" width="720" />
</p>

> Seven MCP tools across three paths: the session read chain (bootstrap → context → query), the write chain (log / notify), and a governance side path (rules / forget); writes take effect on the next session via `memory_bootstrap`.

<p align="center">
  <img src="./assets/lifeos-memory.en.svg" alt="LifeOS Memory System" width="720" />
</p>

**Key strengths**

- **Zero setup**：initialize once to get directory structure, skills, templates, and the memory system — no need to assemble your own toolchain
- **Plain Markdown**：knowledge lives as standard Markdown in a local vault, natively compatible with Obsidian, no format lock-in
- **Agent-agnostic**：six clients including Claude Code, Codex, OpenCode, and Grok Build work out of the box; switching loses no context
- **Persistent memory**：rules, decisions, and profile accumulate in the workspace and keep working across agents and sessions

## Installation and Initialization

```bash
# Step 1: install the CLI globally
npm install -g lifeos

# Step 2: create a new LifeOS workspace (auto-detects language from system locale)
lifeos init ./my-vault

# Or specify language explicitly
lifeos init ./my-vault --lang zh   # Chinese
lifeos init ./my-vault --lang en   # English
```

If you want version control for the vault, initialize and manage Git yourself. LifeOS does not create or manage Git metadata for you.

## Upgrading

When a new version of LifeOS is released, upgrade your existing vault in two steps:

```bash
# Step 1: update the CLI to the latest version
npm update -g lifeos

# Step 2: upgrade vault assets and scaffold
lifeos upgrade ./my-vault
```

`npm update -g lifeos` updates the CLI and built-in resources. `lifeos upgrade` upgrades the vault automatically and keeps the latest rollback backup.

### Rollback

Backups are stored in `.lifeos-cutovers` next to the vault. Find the matching `journal.json` with:

```bash
find /absolute/path/to/.lifeos-cutovers -type f -name journal.json -print
```

Then restore the vault with that journal:

```bash
lifeos upgrade /absolute/path/to/my-vault \
  --restore /absolute/path/to/.lifeos-cutovers/my-vault-<id>/<cutover-id>/journal.json
```

Rollback replaces the entire vault. Save any post-upgrade content you still need before running it.

## Core Features

### Directory Structure

A clear directory structure is the foundation of knowledge learning and research. LifeOS organizes 10 top-level directories around the learning process of "inspiration → research → learn → review → archive":

```
Vault/
├── 00_Drafts/        # Unstructured idea pool for quick captures
├── 10_Diary/         # Daily journal entries (YYYY-MM-DD.md)
├── 20_Projects/      # Active projects
├── 30_Research/      # Deep research reports, organized by Domain/Topic/
├── 40_Knowledge/     # Knowledge base: structured notes + wiki concepts
├── 50_Outputs/       # Deliverables: articles, tutorials, talks, etc.
├── 60_Plans/         # Execution plans from /research and /project
├── 70_Resources/     # Source materials: books, papers
├── 80_Reflection/    # Periodic reviews and system calibration
└── 90_System/        # Templates, schema, prompts, archives
```

1. `lifeos init` generates this default directory structure automatically.
2. All directory names are customizable via `lifeos rename`.

### Learning Workflows

LifeOS provides a set of Agent skills designed around the learning process, connecting "input -> understanding -> output -> reinforcement" into a continuous workflow:

- `/today`, `/brainstorm`, `/ask`: organize the day's focus, clarify questions, and quickly expand ideas
- `/project`, `/research`, `/knowledge`: turn a topic into a project, a research report, and structured knowledge notes
- `/digest`: subscribe to topic updates and generate structured weekly digests from paper sources, RSS, and web search
- `/read-pdf`, `/revise`, `/archive`: move from source extraction, to review and reinforcement, to archiving

### Memory System

LifeOS uses one final contract: `contract_version=2` with `Schema V5`. The MCP server exposes
8 tools: `memory_bootstrap`, `memory_query`, `memory_context`, `memory_log`, `memory_rules`,
`memory_history`, `memory_forget`, and `memory_notify`.

```text
memory_bootstrap
  → resolve skill, project, repository, tool, or file scope through ScopeCatalog
  → memory_context
  → memory_query when source retrieval is needed
  → execute the task
  → memory_notify / memory_log
```

ScopeCatalog is built from installed skills, configured tools and repositories, and projects/files in
`vault_index`. A catalog object is valid even with zero memory items; unknown writes are rejected.
Global profiles enter Layer 0 only. Explicit non-global profiles are returned through
`memory_context.profiles` and the scoped-profile text section without leaking across scopes.

All 8 MCP tools have strict `outputSchema` declarations; successful calls return equivalent `structuredContent` and text JSON. For the seven non-bootstrap tools, a startup failure returns MCP `isError`, preserves the compatible text JSON, and has no structuredContent. Retrieval keeps the compatibility `score` while exposing the real `rankScore`,
`rankPosition`, and traceable evidence. Routine maintenance is single-flight per Vault and follows
`pending → running → succeeded|failed`; explicit `doctor --compact-db` uses a stronger compaction path.

`memory_items` is the current projection and `memory_item_events` is its normal append-only history;
the V4 baseline does not invent pre-upgrade events. MCP exposes no purge operation. The single-item CLI
purge is the only explicit privacy-deletion exception and requires an archived item, matching dual item
IDs, a non-empty reason, and a verified backup first. The measured Schema V6 decision is **No-Go**, so
no section table is created.

## Quick Start

### Supported Clients

`lifeos init` / `lifeos upgrade` automatically register project-level MCP configs. Client config paths and verification status:

| Client | Config file | Verification |
| --- | --- | --- |
| **Claude Code** CLI | `.mcp.json` | Verified on macOS and Linux |
| **Codex** CLI / Desktop | `.codex/config.toml` | Verified on macOS CLI / Desktop, Linux CLI / Desktop, and Windows Desktop |
| **OpenCode** CLI / Desktop | `opencode.json` | Verified on macOS CLI / Desktop, Linux CLI / Desktop, and Windows Desktop |
| **Grok Build** | `.mcp.json` (loads Claude Code format for compatibility) | Verified on macOS and Linux |
| **OMP (Oh My Pi)** CLI | `.mcp.json` (loads Claude Code format for compatibility) | Verified on macOS and Linux |
| **Antigravity** CLI / Desktop | `.agents/plugins/lifeos/` (`plugin.json` + `mcp_config.json`) | Supports Desktop (Antigravity 2.0 / IDE) and CLI (`agy`); verified on macOS Desktop and Linux CLI |
| **DeepSeek Harness (DSH)** | `~/.dsh/cordis.patch.yml` (home-level patch, applies to all profiles) | Auto-registration supported; verified on macOS, Linux, and Windows |

Launch any supported client in the vault directory to use all skills. Every listed Linux client combination has been verified; unlisted platform or client combinations have not yet been validated.

> **Antigravity support**: LifeOS registers a project-level plugin under `.agents/plugins/lifeos/` (`plugin.json` + `mcp_config.json`) that works with both Desktop (Antigravity 2.0 / IDE) and CLI (`agy`). During `lifeos init` / `lifeos upgrade`, it dynamically resolves the local Node executable and `lifeos` entry path (falling back to `lifeos` during ephemeral `npx` runs) so desktop GUI sessions with a minimal `PATH` can launch the server directly. Legacy `lifeos` entries in `.agents/mcp_config.json` are safely migrated and cleaned up on upgrade.

> **DSH Windows support**: The DSH client supports Windows, and the DSH auto-registration in `lifeos init` / `lifeos upgrade` is a cross-platform implementation. On Windows, `~/.dsh` resolves to `%USERPROFILE%\.dsh` (default `C:\Users\<username>\.dsh`), with the same registration logic as macOS: the `mcp-lifeos` plugin entry is merged into `cordis.patch.yml` and applies to all profiles. The project has completed Windows cross-platform fixes (path separators, script entry points, Python Chinese output, etc.), and the CI test matrix covers Windows.

### Prerequisites

| Dependency | Required | Purpose |
|---|---|---|
| **Node.js 24.14.1+ (LTS)** | Required | Runtime for MCP server and CLI |
| **Python 3** | Required | PDF extraction (`/read-pdf`) and digest fetch helpers (`/digest`) |

`lifeos init` checks all prerequisites before creating the workspace.

## CLI Commands

```bash
lifeos init [path] [--lang zh|en] [--no-mcp]              # Create a new vault
lifeos upgrade [path]                                      # Upgrade an existing vault
lifeos upgrade [path] --restore <journal>                 # Restore the entire vault
lifeos doctor [path]                                      # Health check
lifeos rename [path]                                      # Interactive directory rename
lifeos rules list|audit|export [path]                     # Read-only memory governance
lifeos rules classify|archive|restore [path]              # Explicitly govern memory items
lifeos rules purge [path] --item-id N --confirm-item-id N --reason "..." # Purge one archived item after backup verification
lifeos --help                                             # Show help
lifeos --version                                          # Show version
```

## Skills

| Skill | Description |
|---|---|
| `/today` | Morning planning: review yesterday, plan today |
| `/project` | Idea -> structured project |
| `/research` | Topic -> deep research report |
| `/digest` | Topic subscription -> structured weekly digest |
| `/knowledge` | Book/paper -> knowledge note |
| `/revise` | Generate quizzes, grade, and track mastery |
| `/read-pdf` | PDF -> structured notes |
| `/translate` | English PDF chapters -> Chinese companion notes for dual-pane reading with PDF++ |
| `/ask` | Quick Q&A |
| `/brainstorm` | Interactive brainstorming |
| `/archive` | Archive completed projects, processed drafts, completed plans, and diary entries older than the most recent 7 days |

## Custom Research Digests

The `/digest` skill lets you subscribe to papers, RSS feeds, and web updates by topic, and automatically generates structured weekly digests.

### Setup

On first use, run `/digest setup` to enter the interactive configuration:

1. **Define your topic**: provide a topic name and 2–3 sub-areas of interest
2. **Set preferences**: specify whether you lean academic or industry, and list any must-read sources
3. **Generate config**: the Agent recommends RSS feeds, paper sources (arXiv / bioRxiv / SSRN, etc.), web search templates, HuggingFace Papers, and GitHub Trending, then writes the config file
4. **Review and adjust**: the config is saved as Markdown — edit it directly in Obsidian to toggle sources, add or remove RSS feeds, and tweak search keywords

### Run

Once configured, run `/digest <topic>` to generate a digest:

1. **Parse config**: read the topic config and calculate the time window (weekly 7 days / biweekly 14 days / monthly 30 days)
2. **Parallel fetch**: collect data simultaneously from RSS + paper sources, web search, HuggingFace, and GitHub Trending
3. **Deduplicate and categorize**: merge results, remove duplicates, and sort items into configured categories
4. **Output digest**: generate a structured digest with summaries to the drafts directory, highlighting key papers and articles

Multiple topics are supported — each has its own config and produces its own digest independently.

## Custom Expert Prompts

The `/research` skill automatically scans the Prompts directory in your vault for expert prompt files. LifeOS ships with built-in expert prompts for AI/LLM, Math, Art, and History, and you can add your own to extend research capabilities to any domain.

### How It Works

When you invoke `/research`, the Planning Agent:

1. Lists all `.md` files in `{system directory}/Prompts/`
2. Reads each file's frontmatter and **Domain Coverage** section
3. Matches the research topic to the best-fit expert prompt
4. Applies the matched prompt's analytical framework and output format to the research report

### Adding Custom Expert Prompts

Create a `.md` file in your vault's Prompts directory (`{system directory}/Prompts/`). The Planning Agent will pick it up automatically on the next `/research` invocation, with no restart or re-init required. Use the built-in prompts in the same directory as a reference for structure.

## Tech Stack

- **Runtime:** TypeScript + Node.js 24.14.1+ (LTS)
- **Database:** SQLite + FTS5 (full-text search)
- **Segmentation:** @node-rs/jieba (Chinese tokenization)
- **Protocol:** MCP (Model Context Protocol)
- **Vault:** Obsidian (plain Markdown + Frontmatter)

## Development

```bash
git clone git@github.com:luneth90/lifeos.git
cd lifeos
npm install
npm run build    # Compile TypeScript
npm test         # Run tests (431 tests)
npm run dev      # Dev mode (hot reload)
```

## License

[MIT](LICENSE)

## Acknowledgements

This project was inspired by [MarsWang42/OrbitOS](https://github.com/MarsWang42/OrbitOS). 
