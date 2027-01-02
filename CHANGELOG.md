# Changelog

## 2.2.0

Subagent tool calls that name the parent only in `parent_conversation_id` are folded onto the parent session. Inspect, the dashboard, compare, and reports count those calls in the tool breakdown and show the parent and subagent split. A matching `preToolUse` and `postToolUse` pair counts once. Read/Grep before the first Write uses writes from the whole session tree, and the parent-only figure is shown beside it.

The subagent token estimate is labeled a lower bound. It misses the system prompt, tool schemas, and context replayed on later turns. `tokenprof usage import <file.csv>` stores a Cursor usage export locally. Inspect, the dashboard, and compare match those rows to a session by time and show `Real usage (Cursor export)` per model, replacing the estimate when rows match. `--exclude-model` drops other clients' rows. Cost is computed only for models in the pricing table.

## 2.1.6

`tokenprof inspect`, the dashboard, `compare`, and reports now share one session-totals calculation. Cursor `stop`, `afterAgentResponse`, and `sessionEnd` payloads that repeat the same cumulative token snapshot are counted once, including when those hooks carry different `generation_id` values. A later snapshot that drops starts a new delta and is added. A subagent stop that only repeats the parent cumulative is not added again. Cost uses `model_id` when Cursor sends it, and `grok-4.7-high` is priced with the Grok 4.7 rates. The same tool call recorded twice is counted once. Cache-hit rate and waste caps use the corrected totals.

## 2.1.5

In a Cursor window with more than one workspace root, hooks now record each event in the root that contains that event's paths. Later events without a path stay with that session. Events that arrive before any path is known are held in the user Cursor directory and written once the root is known, or to the first root with a low-confidence mark if the session ends first. `TOKENPROF_ROOT` overrides the choice. `tokenprof doctor` reports a session whose tool paths all sit under another project, and `tokenprof move-session` moves that session. Re-running personal init upgrades the hook script and says so. Team hooks use the same path match.

## 2.1.4

Switching from team hooks to personal hooks deletes the project `.cursor/hooks.json` when no hooks remain, and leaves other project hooks untouched. `tokenprof uninstall` does the same, and personal init does not create an empty project hooks file. Init prints what it did with that file. A leftover repo `.tokenprof/runtime` is reported by `tokenprof doctor` and removed by personal init after confirmation or `--yes`.

## 2.1.3

`tokenprof compare` warns that measured cost and tokens are parent-only when a session used a subagent, and points to `Cost with subagent estimate`. A later parent session is no longer folded into an earlier subagent window. Subagent hooks keep `subagent_model` and `agent_transcript_path`. If a child transcript ends on a tool call, the estimate still counts the recorded tool output, including MCP results. Measured child token counts are added to the combined cost when Cursor sends them.

## 2.1.2

`tokenprof init` prints the Personal/Team question, reads the answer, and closes the prompt so the process exits. Personal mode writes user-level Cursor hooks and never changes `package.json` or the lockfile. Team mode uses one stable `node -e` command, which stays CommonJS when the repo sets `"type": "module"`, resolves a pnpm-linked `tokenprof`, and does not commit a hook script. Switching between personal and team removes the other setup after confirmation, or prints the commands when stdin is not a TTY. Team uninstall removes the dependency with the package manager. `tokenprof doctor` reports hook mode, files, package resolution, and the last hook event. Hook failures are appended to `.tokenprof/hook-errors.log`, with secrets redacted.

## 2.1.1

Team `init` now reports ignored `.tokenprof` data files separately from `.tokenprof/config.json`, which stays available to commit. CI uses `actions/checkout@v7` and `actions/setup-node@v7`, and pull-request checks run for pull requests targeting `main`.

## 2.1.0

`tokenprof init` can install in Personal or Team mode.

Personal mode is unchanged: hooks stay local to the current user, with a copied runtime under `.tokenprof/runtime/`.

Team mode pins `tokenprof` in `devDependencies`, writes a committed Cursor hooks config that calls `node_modules/tokenprof`, and no-ops when that package is missing so a teammate's agent is never blocked. tokenprof itself does not use the network: it prints the package-manager install command, and runs that command only after confirmation or `--yes`. Session data stays gitignored; `.tokenprof/config.json` may be committed for shared settings such as default `--redact` and pricing overrides.

## 2.0.0

BREAKING: removed `optimize`

`tokenprof optimize` generated LLM-ready prompts that added extra context and instructions. Measured follow-up sessions then cost more tokens than the original prompts, because those added instructions triggered more reads and turns.

tokenprof is now a pure token profiler: it measures, explains, and compares real sessions (`report`, `inspect`, `compare`, `advise`, `audit`, `ui`, `--redact`). Use `tokenprof compare` on two real sessions to verify whether a prompt or rules change actually helped.

LLM turn counting no longer treats one Cursor `generation_id` as one model round, and no longer splits turns by a 2 second gap between tool completion times. When a local transcript is available, turns are assistant messages that issue at least one tool call (`measured (transcript)`). Otherwise turns are estimated by clustering tool start times (`estimated from timing`), with a confidence hint. `compare` warns when either side's turn count is estimated and points to cost and tokens as the reliable comparison metric.
