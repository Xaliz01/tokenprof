# tokenprof

Local-first token profiler for AI coding agents.

**Measure, explain, and compare real sessions — every codebase has different bottlenecks.**

`tokenprof` installs 100% passive hooks that record what your coding agent actually does (reads, greps, writes, shell output sizes, stop-event token metrics). Then it reports sessions, inspects one run, compares two real sessions, audits repository facts, and serves a local dashboard — offline, with zero runtime dependencies.

## Why

Agent cost and latency rarely come from “the model alone.” They come from workflow shape: re-reading the same files, dumping huge test logs into context, wandering through many reads before the first edit, or replaying a large baseline prompt on every turn. A high cache-hit rate is healthy; it does not cancel a large prompt.

`tokenprof` makes those patterns visible so you can change one lever and measure the delta. Use `tokenprof compare` on two real sessions to verify whether a prompt or rules change actually helped.

## Requirements

- Node.js **>= 18** (`.nvmrc` → 20)
- Zero runtime npm dependencies (Node built-ins only)

## Quickstart

```bash
# from any repo you want to profile
npx tokenprof init
```

By default this is a **Personal** install: tokenprof is not added to the profiled repo's `package.json`.

Personal mode writes Cursor hooks to `~/.cursor/hooks.json` and never writes the repository `.cursor/hooks.json`. It records `postToolUse`, `afterShellExecution`, `afterAgentResponse`, `stop`, `preCompact`, `subagentStart`, and `subagentStop`, and adds `.tokenprof/` to `.gitignore`. The user hook resolves the workspace from the hook payload, so multi-root windows still record into the matching repo.

When stdin is a TTY, `init` asks for Personal (default) or Team. Use `--mode personal|team` and `--yes` for scripts. A non-TTY `init` without `--mode` stays Personal.

By default, personal `init` copies tokenprof into `~/.cursor/tokenprof/runtime/` and pins `process.execPath` plus a user-level `.cjs` hook. Cursor runs hooks outside your interactive shell, so a `PATH` lookup for `tokenprof` or `node` is unreliable after `npx`, nvm, or fnm. The copied runtime keeps hooks working after the npx cache is cleaned. `--local` remains an alias for this pinned install.

Optional installs:

```bash
npx tokenprof init --global
npx tokenprof init --command '/usr/bin/node /path/to/tokenprof/bin/tokenprof.js hook'
```

Use `--global` only when `tokenprof` and Node **>= 18** are already visible to Cursor.

Hooks never block the agent and never inject warnings into the conversation.

## Updates

Upgrade an existing install with:

```bash
npx tokenprof@latest update
```

`update` fetches the published package, runs that latest CLI, refreshes `.tokenprof/runtime/`, and rewrites tokenprof hooks as needed. Cursor hooks keep calling the copied runtime, so they pick up the new files on the next event. tokenprof is still not added to the profiled repo's `package.json`.

Do not upgrade by running `update` or `init` from the already-copied runtime (`node .tokenprof/runtime/bin/tokenprof.js update`). That process is the installed copy. Use `npx tokenprof@latest update` so npm resolves the current release.

If a later command is launched from a newer tokenprof than `.tokenprof/runtime/`, tokenprof still refreshes the copied runtime automatically. User-facing commands also print a warning when this CLI is older than the published npm version, or when `.tokenprof/runtime/` is older than the CLI being run. The warning does not fail the command. Cursor hook invocations skip the npm check so they stay fast.

The dashboard shows the version of the `tokenprof ui` process that is serving it.

Run a normal coding session, then:

```bash
npx tokenprof report
npx tokenprof inspect
npx tokenprof compare <sessionA> <sessionB>
npx tokenprof advise
npx tokenprof audit
npx tokenprof ui
```

Remove only tokenprof hooks (other hooks stay intact):

```bash
npx tokenprof uninstall
```

## Use it with your team

```bash
npx tokenprof init --mode team
# then run the printed install command, for example:
npm install --save-dev tokenprof@2.2.0
```

Team mode pins the current tokenprof version in `devDependencies` and writes one stable project hook command for every event. The command is a `node -e` script, so it stays CommonJS when the repo `"type"` is `"module"`, and it resolves `tokenprof` through the package layout, including a pnpm symlink. No hook script is committed, so a typed ESLint config does not need an ignore for tokenprof. If `node_modules/tokenprof` is missing, the hook exits 0 and records nothing, so a teammate who has not installed yet is not blocked.

Cursor asks once: `Run hook command from this workspace?` That prompt is Cursor approving project hooks from `.cursor/hooks.json`. It asks again when that file or its commands change. Team commands contain no absolute paths, user names, versions, or timestamps, and a second `init` leaves `.cursor/hooks.json` unchanged, so Cursor does not need to ask again. Personal hooks live in the user hooks file and do not use that workspace prompt.

tokenprof itself stays local and does not call the network. It detects npm, pnpm, yarn, or bun from the lockfile and prints the exact install command. It runs that command only after you confirm, or when you pass `--yes`.

**Commit:** `.cursor/hooks.json`, `package.json`, the lockfile, and optionally `.tokenprof/config.json`.

**Keep private:** `.tokenprof/sessions.jsonl`, `.tokenprof/annotations.json`, `.tokenprof/reports/`, and `.tokenprof/runtime/`.

`.tokenprof/config.json` can set `"redact": true` and `pricing` overrides keyed by model id (`input`, `output`, `cacheRead`, `cacheWrite`, USD per 1M tokens).

If Personal hooks are already installed, Team init asks before removing them, including user-level hooks outside the repo, so the same session is not recorded twice. Personal init in a repo that already has the team setup asks before removing the shared hooks and the `tokenprof` dependency. If that removal leaves no project hooks, tokenprof deletes `.cursor/hooks.json` and prints that it did so. Other project hooks stay in place. Personal init does not create a project hooks file.

`tokenprof uninstall` removes Personal or Team hooks. Team uninstall removes `tokenprof` with the detected package manager after confirmation or `--yes`, so the lockfile is updated too. Without a TTY and without `--yes`, it prints the exact command. Session files are left in place.

`tokenprof doctor` reports the install mode, user and project hook files, package resolution, Node path, the last hook event, and where sessions are written.

## Commands

### `tokenprof init [--mode personal|team] [--yes] [--local] [--global] [--command <cmd>] [--adapter cursor|claude-code]`

Installs hooks for this workspace. Personal is the default. Team mode is described in [Use it with your team](#use-it-with-your-team).

### `tokenprof update [--local] [--global] [--command <cmd>] [--adapter cursor|claude-code]`

Fetches the latest published tokenprof (`npx tokenprof@latest update`), then refreshes `.tokenprof/runtime/` and rewrites tokenprof hooks for the current workspace. Keeps the copied runtime for Cursor hooks. Does not add tokenprof to the profiled repo's `package.json`.

### `tokenprof report [--last N] [--exclude-model <pattern>] [--redact] [--md] [--json] [-o|--out [path]]`

Lists recent sessions (default last 10) with session id, time range, duration, model(s), estimated cost, input / cache-read / output tokens, tool breakdown, subagent count, and waste signals. Child conversations launched by subagents are folded into the parent session, so the list stays comparable. Tool calls are recorded hook calls, with the parent and subagent split. A subagent token estimate is labeled a lower bound. When a Cursor usage export has been imported, the report shows `Real usage (Cursor export)` for matching rows.

### `tokenprof inspect [session-id] [--exclude-model <pattern>] [--redact] [--md] [--json] [-o|--out [path]]`

Detailed autopsy of one session (defaults to most recent; supports id prefix match):

- Exploration vs execution (Read/Grep before vs after first Write in the session tree, plus the parent-only figure)
- Hottest / re-read files (full vs sliced) with optional `est.` token/$ impact
- Verbose shell commands (output chars/KB injected into context) with `est.` replay cost
- Loop / waste signals sorted by highest estimated impact when size is known
- Subagent breakdown: parent vs subagent tool calls, plus each child's type, task, tool count, re-reads, grep volume, waste signals, and estimated impact
- Tool calls are recorded hook calls. The breakdown includes subagent Write, Edit, and other tools, with a parent and subagent split. Read/Grep before the first Write uses the first write in the whole session tree, and the parent-only figure is shown too.
- When Cursor omitted child token counts, a **lower bound** subagent cost estimate from the child transcript and recorded tool output. It misses the system prompt, tool schemas, and later context replay. Measured parent cost stays separate.

### `tokenprof usage import <file.csv> [--exclude-model <pattern>]`

Imports a Cursor usage export that you downloaded from the dashboard. Rows stay in `.tokenprof/usage.jsonl`. Inspect, the dashboard, compare, and reports match a row to a session when its timestamp falls between the session start and end, plus a two-minute margin. `--exclude-model` drops rows whose model matches a substring or `*` pattern, at import time or when reading a session, which is useful when the same export also contains another client's rows. Cost is shown only when the model is in the built-in pricing table and the row has input or output tokens. Otherwise the row contributes tokens only.

`est.` waste impacts multiply by remaining **LLM turns** (parallel tool calls within ~2s are one turn), then cap/scale against the session’s real token & cost totals so a single re-read can never exceed what the session actually spent.

Example:

```text
Session: sess-alpha-11111111
  Time: 2026-03-01 10:00:01Z → 2026-03-01 10:05:00Z (4m 59s)
  Models: claude-sonnet-4
  Estimated cost: $0.147750
  Tokens: 20.0k in (20.0k uncached · 80.0k cache read · 5.0k cache write) · 3.0k out (80% cache hit)
  Tool calls: 9 recorded hook calls (9 parent, 0 subagent)

--- Tool breakdown ---
Tool   Count
Read   4
Grep   2
Shell  2
Write  1

--- Exploration vs Execution ---
  Read/Grep before first Write: 5 (83.3%)
  Read/Grep after first Write: 1

--- Top verbose Shell commands ---
Command                     Runs  Max output         Est. impact
npm test -- packages/...    2     15000 (14.6KB)     est. ~Nx / est. ~$Y
```

### `tokenprof compare <sessionA> <sessionB> [--require-success] [--task <id>] [--redact] [--md] [--json] [-o|--out [path]]`

Side-by-side A/B comparison of two real sessions, with exact deltas and % changes (cost, tokens, tool counts, parent vs subagent tool calls, subagents started, exploration-before-write, largest shell output, duration). This is the way to verify whether a prompt, rules, or workflow change actually helped: record a baseline session, apply one change, record a comparable session, then compare. Compare the parent session ids; a subagent conversation id resolves to its parent. When either session used subagents, compare also lists waste by parent and by each child. When turn counts on either side are estimated from timing, compare warns that those counts are estimates and that cost and tokens are the reliable comparison metric.

`Estimated cost (USD)` stays the measured parent cost. Cursor still omits subagent token counts, so compare adds **Subagent cost estimate (USD)** and **Cost with subagent estimate (USD)**. Those rows are marked `est.` and the output states that they are estimates, not billed cost. The same estimator runs on A and B: child transcript text plus recorded tool-output sizes, about 4 characters per token, each turn replaying the growing context. The first turn is priced as uncached input; later turns price the previous prompt as cache read and only the new tokens as uncached. Use the estimate rows to compare two runs that launched subagents. Do not treat them as the invoice.

`--require-success` refuses the comparison unless both sessions are marked successful. `--task <id>` also requires both sessions to carry that task id, so a cheaper failed run is not treated as a win.

```bash
tokenprof mark sess-a --task fix-login --pass
tokenprof check sess-b --task fix-login --check "npm test"
tokenprof compare sess-a sess-b --require-success --task fix-login
```

`check` runs the command in the repo and records success only when it exits 0. `mark` records a manual pass or fail.

```text
Compare sess-alpha vs sess-beta
Metric                            A          B          Δ                    %
Estimated cost (USD)              $0.084900  $0.021450  -$0.0630 (-74.7%)    -74.7%
Input tokens                      20.0k      5.0k       -15.0k (-75%)        -75%
Read calls                        4          1          -3 (-75%)            -75%
Exploration before first Write    5          1          -4 (-80%)            -80%
```

### `tokenprof advise [--last N] [--redact] [--md] [--json] [-o|--out [path]]`

Aggregates recent sessions into the top 2–4 bottlenecks grounded in measured session data (re-reads, noisy shell output, pre-write exploration, prompt volume per turn, grep volume). Each item cites the evidence from those sessions. After you change one lever, verify the result with `tokenprof compare`. Advise does not rewrite prompts and does not claim a token saving.

### `tokenprof ui [--port <port>] [--no-open] [--redact] [--file <path>] [--root <path>]`

Opens a **100% local** web dashboard on `127.0.0.1` (default port `4173`) with Overview, Compare, Advise, and Audit tabs. Zero external network calls — no CDNs, fonts, or remote scripts. Re-reads `.tokenprof/sessions.jsonl` on each Refresh / `/api/data` request. The Advise tab can filter by session (or show all sessions) and lists which sessions each bottleneck concerns.

Overview shows whether each session is marked pass, fail, or unmarked, and how many subagents that parent session launched. The selected session leads with the **session total** in dollars and tokens, then a breakdown of the parent agent versus subagents. Parent figures are the measured Cursor stop metrics. Subagent figures stay labeled `est.` when Cursor omitted child token counts. The session detail keeps the session-wide waste panels. Subagents are listed as compact rows (parent first, then each child) so a session with many children stays readable; open a row for re-reads, grep volume, noisy shell output, and waste. Compare shows measured deltas between two parent sessions, plus parent vs subagent tool calls and the same per-actor waste split so two sessions that both used subagents stay readable. Compare uses measured parent cost. When subagents ran, Compare also shows the labeled subagent cost estimate. Use Compare to check whether a later real session actually cost less.

**Approve, task, and tag sessions from the dashboard.** The session detail toolbar includes Pass / Fail / Clear, a task id field, and a tag input. Passing a session sets `success: true` in the annotation (the same `.tokenprof/annotations.json` used by `tokenprof mark --pass`). The task id is the same field used by `tokenprof mark --task` and `compare --task`. Tags are free-form labels (e.g. `baseline`, `v2`, `experiment-A`) stored alongside the annotation. Status, task, and tags are visible in the session list, Compare selectors, and Advise selectors. The session list includes status, tag, and task filters for quick visual scanning. All mutations use local `POST` API endpoints (`/api/sessions/:id/approve`, `/api/sessions/:id/tags`) and are disabled when `--redact` mode is active (the dashboard shows read-only badges). The CLI `mark` / `check` commands and dashboard approve stay in sync through the shared `annotations.json` file.

```bash
npx tokenprof ui
npx tokenprof ui --port 4173 --no-open
npx tokenprof ui --redact          # lock redaction on (API never leaks raw paths)
npx tokenprof ui --file path/to/sessions.jsonl
```

- Binds **only** to `127.0.0.1` (never `0.0.0.0`)
- Auto-opens your browser unless `--no-open` is passed (macOS `open` / Linux `xdg-open` / Windows `cmd /c start`); browser failures never stop the server
- If the default port is busy and `--port` was not set, tries the next free port
- `--port 0` binds an ephemeral port (useful in tests)
- Token counts in the UI use compact formatting (`5.10M`, `128k`) with exact integers available via tooltip; `/api/data` JSON keeps raw integers

Terminal / Markdown `report`, `inspect`, and `compare` use the same compact token formatting. `--json` always keeps exact integer counts.

```text
tokenprof advise — 2 session(s)

1. Noisy shell output flooding context
   Evidence: 1/2 session(s) had shell outputs ≥5KB (largest 14KB).
   Try next: Filter noisy commands at the source…

2. Hot files repeatedly re-read
   Evidence: "src/widget.ts" was read 6 times across 2 session(s).
   Try next: Classify each re-read before acting. Re-read a source file only after it changed or when a different region is needed. Ignore lockfiles and generated files; never split them. Use Grep, jq, or offset reads for contracts.

```

### `tokenprof audit [dir] [--sessions <path>] [--copy] [--redact] [--json] [-o|--out [path]]`

Static repository audit grounded in concrete repo facts. Analyzes any local codebase (default `.`) for ignore gaps, instruction-file sizes, MCP config, oversized files, naming collisions, and agent discovery files across Cursor, Claude Code, and Codex. Findings describe what is on disk. They do not claim a token saving. After a change, re-run audit; when sessions exist, verify workflow cost with `tokenprof compare`. Zero external calls — purely offline deterministic analysis.

**Audit axes:**

1. **Ignore & exploration noise** — Detects missing `.cursorignore`, unignored build/cache directories (`dist/`, `build/`, `.next/`, …), nested lockfiles, minified bundles, source maps, snapshots, Drizzle snapshots and `_journal.json`, and large data files. Uses gitignore-style matching. A standard `migrations/meta/` folder can be ignored as a directory; unknown files in that folder stay readable until a human confirms them. Suggests concrete ignore entries for noise, and lists contracts/schemas in a reference section so they are not ignored without confirmation. `.claudeignore` is suggested only when the repository shows Claude Code use.
2. **Instruction & rule tax** — Parses `.cursor/rules/*.mdc` frontmatter, calculates `alwaysApply` token tax per turn, flags plain `.md` in rules (ignored by Cursor), orphan `.mdc` without scope, oversized `AGENTS.md` / `CLAUDE.md`, duplicate instruction files, and legacy `.cursorrules`. When alwaysApply tax is ~0 and broad glob-scoped rules exist, the audit adds an informational glob-rule size note that is not added to fixed tokens/turn.
3. **MCP schema overhead** — Counts project-scoped MCP servers, estimates baseline schema token tax (~1,500 tokens/server/turn), warns when >3 servers configured. With session data, cross-checks configured servers against actual tool invocations to flag unused servers.
4. **File sizing ("token bombs")** — Classifies oversized files (warning >400 lines, high >800 lines) before recommending an action. Lockfiles, build output, snapshots, maps, and Drizzle metadata should be ignored, never split. Contracts and schemas stay in the reference section for Grep, jq, or offset reads. Production source files may be split, and each path is named once with its own token estimate. Tests, mocks, and integration files are listed separately from production split advice. Generated dumps are capped, and `migrations/meta` dumps collapse to the directory already suggested. With session data, cross-references Read counts and session counts to surface high-impact hotspots.
5. **File naming & grep ambiguity** — Detects excessive generic filename collisions (`utils.*`, `helpers.*`, `types.*`, `index.*`) that degrade agent grep/glob precision.
6. **Agent ergonomics & discovery** — Checks for root `AGENTS.md` / `CLAUDE.md` with test/build/lint docs, placeholder test scripts, and tokenprof hooks. If Cursor rules already document those commands, the brief says so and does not ask the agent to check again.

**Output:** Overall readiness score (0–100), estimated per-turn fixed context tax, findings grouped by severity (`high`, `medium`, `info`) with actionable fixes, and a suggested `.cursorignore` snippet.

The dashboard Audit tab shows four indicators:

- **Readiness score** — starts at 100. Each high finding subtracts 12, medium 5, info 1. Floor is 0.
- **Fixed tokens/turn** — estimated tokens injected on every turn: `alwaysApply` rules plus MCP schema overhead (~1,500 tokens per configured server).
- **Findings** — number of issues found across all audit axes.
- **Session events** — recorded events from `.tokenprof/sessions.jsonl` used to flag unused MCP servers and oversized files that are frequently read. Shows `—` when no session file is present.

```bash
tokenprof audit                           # audit current directory
tokenprof audit /path/to/repo             # audit a specific repo
tokenprof audit --json                    # machine-readable JSON output
tokenprof audit --copy                    # copy the audit findings brief to clipboard
tokenprof audit --redact                  # anonymize paths and server names
tokenprof audit --sessions path/to/file   # explicit sessions file for cross-referencing
tokenprof audit -o                        # write to .tokenprof/reports/audit-<ts>.md
```

The `--sessions` flag overrides the default `.tokenprof/sessions.jsonl` path. When session data is available, audit cross-references MCP server usage and oversized file read counts for deeper findings.

`--copy` generates a Markdown brief from the audit findings and copies it to the clipboard using platform-native tools (`pbcopy` on macOS, `wl-copy` / `xclip` / `xsel` on Linux, `clip` on Windows). The brief lists measured repository facts and starts with guardrails: do not modify lockfiles, generated artifacts, or migration metadata; do not chase the readiness score; confirm before ignoring a contract or splitting a module. Re-running audit is a measurement, not the goal.

The local web dashboard (`tokenprof ui`) includes an **Audit** tab with the same analysis via `GET /api/audit`, a **Copy audit prompt** button, and `--redact` lock mode support. The header shows the running tokenprof version.

### Turns, cache, and compaction

Cursor `generation_id` changes once per user message, not once per assistant message that launches tools. A single user request can therefore share one `generation_id` across 100+ tool calls. `afterAgentResponse` and `stop` fire when that user request finishes and carry the request's token totals; they do not mark each tool-calling round. `afterAgentThought` records thinking text, not tool batches. `postToolUse` does record `duration` (ms), `tool_use_id`, and, when session recording is on, `transcript_path`.

LLM turns are counted in this order:

1. **Transcript.** If the parent transcript is available (`transcript_path` on a hook event, or `~/.cursor/projects/.../agent-transcripts/<conversation>/<conversation>.jsonl`), each assistant message that issues at least one tool call is one turn. Text-only assistant messages are counted separately. The source label is `measured (transcript)`.
2. **Claude / Codex message ids.** Those adapters attach a generation id per assistant message or rollout turn, so that grouping stays in use when every tool has an id and the tools-per-turn ratio is plausible.
3. **Start-time clustering.** If only hook timing is available, tokenprof estimates turns from tool start times and labels the source `estimated from timing`. Inspect and the dashboard also show a confidence hint.

Start-time clustering:

- Hook timestamps are completion times. When `duration` was recorded, start = end − duration. Otherwise the completion time stands in for the start, and confidence is lower.
- Tools whose start times fall within 2 seconds of the batch's first start belong to the same turn, even if they finish much later. That keeps a test command and a lint command launched together in one turn.
- When duration is known, a new turn begins when a tool starts after the previous batch's tools have finished, plus 250 ms. That splits two fast consecutive model rounds whose completions are less than 2 seconds apart.
- Without duration, only the 2 second start window applies, because completion gaps cannot tell a slow parallel tool from a new round.

`inspect` and the dashboard show the source label and, for estimates, the confidence hint. Per-turn `stop` metrics are still shown when Claude or Codex generation ids identify each turn. Cursor `stop`, `afterAgentResponse`, and `sessionEnd` metrics are cumulative snapshots. Inspect, the dashboard, and compare share one total: a repeated snapshot is counted once, and a later snapshot is added only when the counters drop and the new values are deltas. Token fields are optional: a payload without usage stays unmeasured instead of being recorded as zero. Subagent tool calls are attached to the parent conversation when Cursor provides `parent_conversation_id`, `parent_agent_id`, `parent_tool_call_id`, `child_conversation_id`, a Task `agentId`, a `transcript_path` under `agent-transcripts/<parent>/subagents/`, or a prior `subagentStart` mapping. Already-recorded child conversations are folded onto the parent at read time, including older sessions whose child hooks had no parent field, when exactly one parent had an open subagent in that time window. Cursor does not currently put token counts on `subagentStop`, and parent `stop` / `afterAgentResponse` totals exclude subagent usage, so measured child turns stay unmeasured. `compare` keeps that measured parent total on the first cost row and warns that it is parent-only. Use `Cost with subagent estimate` when one arm did its exploration in a subagent. A later parent session is not folded into an earlier subagent just because it finished inside that time window. Inspect and compare then attach a separate **estimate**: they read `agent-transcripts/<parent>/subagents/<child>.jsonl` when that file is present (from a recorded `transcript_path`, or from `~/.cursor/projects`), add recorded child tool-output sizes, convert about 4 characters to one token, and replay context across turns. `TOKENPROF_CURSOR_PROJECTS` overrides the project-transcript roots. The estimate omits the system prompt, tool schemas, and cache, and prices input as uncached. It is labeled `est.` and is not mixed into the measured parent total. If Cursor later sends child token counts, those measured counts are used and no transcript estimate is added for that child. Per-subagent waste is still attributed from that child's tool actions: repeated reads, grep volume, exploration before the first write, and shell output size. Those action estimates are not capped to the parent's measured tokens. After `npx tokenprof@latest update`, the copied runtime and hooks refresh together. Duplicate `stop` payloads for the same `generation_id` are counted once. `preCompact` ends context carry at compaction, so a replay estimate does not run past the summary. Claude transcript tools share the assistant `message.id` with that message's usage. Live Claude `Stop` hooks do not carry token counts, so tokenprof reads `transcript_path` and sums usage by `prompt_id`. Codex rollouts attach the last cumulative token snapshot to the final tool turn. Codex ingest keeps only rollouts whose `cwd` matches the workspace.

`postToolUse.tool_output` is measured when present. If that field is a JSON string, tokenprof measures the decoded `content` / `stdout` text.

### `tokenprof bench <init|record|report>`

Manual regression bench for agent rules. `bench init` writes `tokenprof.bench.json`. After a session, `bench record <session> --task <id>` runs that task's `check` command. `bench report` compares the first successful run with the latest successful run and excludes failures from the cost delta.

```bash
tokenprof bench init
tokenprof bench record sess-a --task example-task
tokenprof bench report
```

### `tokenprof ingest [--adapter claude-code|codex]`

Imports local Claude Code transcripts and Codex rollouts into `.tokenprof/sessions.jsonl`, using the same report, inspect, and compare commands. Claude usage is deduped by `message.id`. Codex keeps the last cumulative token snapshot.

```bash
tokenprof init --adapter claude-code
tokenprof ingest --adapter claude-code
tokenprof ingest --adapter codex
```

`TOKENPROF_CLAUDE_DIR` and `TOKENPROF_CODEX_DIR` override the default transcript locations.

## Writing reports with `--out` / `-o`

`-o` / `--out` writes `report`, `inspect`, `compare`, `advise`, or `audit` output to a file (parent directories are created automatically):

```bash
tokenprof inspect --out report.md
tokenprof inspect -o reports/session.json
tokenprof report --out=out/summary.md --redact
tokenprof compare sess-a sess-b --out compare.json
```

If the path ends in `.md` / `.markdown` or `.json` and you did not pass `--md` / `--json`, the format is inferred. Explicit `--md` / `--json` always wins.

Bare `--out` / `-o` (no path) writes Markdown into the gitignored reports folder:

```bash
tokenprof inspect --out
# → .tokenprof/reports/inspect-YYYYMMDD-HHMMSS.md

tokenprof report --out --json
# → .tokenprof/reports/report-YYYYMMDD-HHMMSS.json
```

Stdout prints a short confirmation (`Wrote inspect output to …`) instead of the full report body.

## Safe sharing with `--redact`

`--redact` anonymizes repo names, file paths (e.g. `area-1/file-a.ts`, preserving extensions and directory grouping), grep patterns, and shell commands (`shell:test`, `shell:typecheck`, `shell:git`, `shell:cmd-1`, …).

Use it when pasting into an AI chat, a PR, or a workplace doc:

```bash
tokenprof inspect --redact --md
tokenprof advise --redact --md
tokenprof compare sess-a sess-b --redact --md
tokenprof inspect --redact --out
```

## Adapter architecture

Cursor is the default hook adapter. Claude Code hooks and transcript ingest, plus Codex rollout ingest, register beside it. The profiler and CLI talk only to a normalized event shape.

```text
src/
  adapters/
    base.js      # adapter contract
    cursor.js    # Cursor hooks → normalized events
    index.js     # registry
  commands/      # init, update, uninstall, ingest, hook, report, inspect, compare, mark, check, bench, advise, audit, ui
  lib/           # storage, pricing, redact, analyze, format, project-conventions, clipboard, hooks, runtime, update-check, gitignore, ui-data
  ui/            # self-contained local dashboard HTML (no external assets)
```

## Model pricing

Stop events capture `input_tokens`, `output_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens`. Estimated cost uses a built-in, extensible table covering current Cursor / Grok Build list prices for Grok, Composer, Claude, GPT, and Gemini, with a conservative fallback for unknown models. Grok 4.7 is $2 / $0.50 / $6 per million input / cache-read / output tokens at standard speed.

When `input_tokens >= cache_read_input_tokens` (Cursor stop-hook style), `input_tokens` is treated as **inclusive** of cache-read/write so uncached input is `max(0, input - cache_read - cache_write)`. That keeps cost and cache-hit rate accurate for already-recorded `.tokenprof/sessions.jsonl` files as well as new sessions.

## Privacy & local-first

- Data stays in `.tokenprof/sessions.jsonl` inside your repo workspace
- Personal `init` writes `~/.cursor/hooks.json` and gitignores `.tokenprof/`
- Team `init` commits `.cursor/hooks.json`, and gitignores session data while allowing `.tokenprof/config.json`
- `.claude/settings.json` is left tracked: Claude Code stores project settings there beside tokenprof hooks
- Session data stays local. User-facing commands may ask the npm registry for the published tokenprof version; Cursor hooks do not. `tokenprof ui` itself stays offline
- `tokenprof ui` binds to `127.0.0.1` only; `--redact` locks the local API against raw path leakage
- Hooks are append-only telemetry — they do not block tools or inject messages into the agent

## Development

```bash
npm test
```

CI runs `npm test` on Node 18, 20, and 22.

## License

MIT
