# C.connect — Specification & Implementation Plan

## Short Spec

- **Name**: **C.connect** (display name, README, messages); `c-connect` (package name, IDs, folder names); `C.connect.mcpb` (extension bundle).
- **Architecture**: Local stdio MCP server in TypeScript on Node (`@modelcontextprotocol/sdk` + `zod`), packaged as a `.mcpb` (MCP Bundle, `manifest_version: "0.3"`). No network ports, no web UI, no database, no accounts.
- **Execution (`agy` CLI 1.6.2)**:
  - Spawns the official `agy` CLI in headless print mode (`--print`, `--output-format stream-json` or `json`) using `child_process.spawn` with an argument array (`shell: false`).
  - **Explicit `--mode`**: `agy` 1.6.2 defaults to `auto` mode, so C.connect **must** pass `--mode` explicitly on every run (`plan` by default, or `accept-edits`).
  - **Safe prompt passing**: Do **not** rely on `--` for prompts starting with `-`. Use `--print --input-format stream-json --output-format stream-json` and send the prompt as an NDJSON message over `stdin` (closing `stdin` after sending), so prompts are never parsed as CLI flags.
  - **Other real `agy` flags**: `--sandbox`, `--print-timeout <duration>`, `--model <id>`, `--conversation <id>` (for `agy_continue`), `agy login --status` (exits 0 if signed in, 1 otherwise), `agy models`, `agy --version`.
  - Long-running tasks run in the background and persist state on disk (`~/.c-connect/jobs/` + per-workspace `.c-connect/`) so they survive restarts.
- **Tools**:
  - `agy_health`: Locates `agy` (PATH + standard OS install locations + optional configured path), runs `agy --version` and `agy login --status`, reports found, version, and sign-in state.
  - `agy_start`: Validates workspace against user-configured allowed folders (via `fs.realpath`), starts a background `agy` headless job (explicit `--mode plan` default or `accept-edits`, optional `--model`, `--sandbox`), returns `job_id` immediately.
  - `agy_status`: Returns job state, elapsed time, and short progress summary.
  - `agy_result`: Returns capped (~4,000 chars) final answer, changed files, denied actions (from `stderr`/events — never marking a run with denials as a clean success), token usage, quota notices, and full log file path.
  - `agy_continue`: Sends a follow-up prompt in an existing conversation using `--conversation <id>`.
  - `agy_cancel`: Terminates a running job and its child process tree.
  - `agy_models`: Lists available models via `agy models`.
  - `agy_resume`: Reads workspace `.c-connect/PROGRESS.md`, `.c-connect/CONTEXT_LOG.md`, job log, and `git status`, then starts a new `agy` conversation with a concise summary of goal, done, next, and decisions.
- **Security**:
  - Default mode is `plan`; `--mode` is always passed explicitly; `--dangerously-skip-permissions` is never used and cannot be enabled.
  - Workspace paths are resolved with `fs.realpath` and strictly checked against allowed workspace roots (blocking symlink escapes).
  - Argument arrays only (`shell: false`), with prompts passed via `stdin` (`--input-format stream-json`) so prompts starting with `-` are never parsed as flags.
  - `--sandbox` enabled where supported; `--print-timeout` / max runtime and max concurrent jobs enforced.
  - Output treated as untrusted data; secrets/tokens redacted (`[REDACTED]`) before logging or returning.

## Staged Plan

- **Stage 0**: Environment & doc checks, `SPEC.md`, `PROGRESS.md`, `CONTEXT_LOG.md`, `AGENTS.md`, `git init`, user approval + `agy` CLI installed & signed in.
- **Stage 1**: Project scaffolding (`package.json`, `tsconfig.json`), `agy` binary discovery, and `agy_health` tool + unit tests.
- **Stage 2**: Path/workspace security validation, secret redaction, background job runner, `agy_start`, `agy_result`, and fake-`agy` tests (including path escapes and permission denials).
- **Stage 3**: `agy_status`, `agy_cancel`, `agy_continue`, `agy_models`, disk persistence across restarts, and tests.
- **Stage 4**: Project resume (`.c-connect/PROGRESS.md`, `.c-connect/CONTEXT_LOG.md`, `.gitignore` update, quota-limit handling, `agy_resume`) and tests.
- **Stage 5**: `manifest.json`, `.mcpb` packaging (`C.connect.mcpb`), plain-English `README.md`, one real end-to-end run, and final gap/risk report.

---

## Original Prompt (Verbatim)

```markdown
# Build prompt: C.connect (Claude Desktop to Antigravity)

Paste everything below into Antigravity, opened on an empty folder.

---

## Goal
The project is named **C.connect**. Show that name in the extension, the README and messages. Where uppercase letters or dots are not allowed (package name, IDs, folders), use `c-connect`. Name the package file `C.connect.mcpb`.

Build a Claude Desktop extension (`.mcpb`) that lets me give tasks to Antigravity from a Claude Desktop chat. It is a local stdio MCP server that runs the official, unmodified Antigravity CLI (`agy`). I am on Claude's free plan, so it must be easy to install and must use as little of my Claude usage as possible.

## Scope
Claude Desktop only, on the same computer as `agy`. The app is already installed on my machine. Do not build or plan any web, mobile, remote connector or hosted server version. Do not open a network port; talk to Claude Desktop over stdio only.

## Before writing code
1. Check the current docs and do not rely on memory:
   - https://antigravity.google/docs/cli/headless/
   - https://antigravity.google/docs/cli/reference/
   - https://antigravity.google/terms
   - the current MCP TypeScript SDK and `.mcpb` manifest docs
2. Detect my OS. Run `agy --version` and `agy --help`. If `agy` is missing or signed out, tell me what to do and wait. Never ask for my password or token.
3. Look at these existing projects for ideas and pitfalls: github.com/TurkerYakup/mcp-server-google-antigravity and github.com/ganyask12/agy-bridge. Do not copy code without keeping its license notice.
4. Write a short spec and plan, then wait for my approval.

## Rules
- Use only `agy` headless mode. Never read or reuse OAuth tokens, call private endpoints, proxy models, pool accounts or automate the Antigravity UI.
- TypeScript on Node, official MCP SDK, as few dependencies as possible.
- No web dashboard, database or accounts.

## Tools to expose
| Tool | What it does |
|---|---|
| `agy_health` | Is `agy` found, which version, is it signed in |
| `agy_start` | Start a task (prompt, workspace folder, mode `plan` or `accept-edits`, optional model). Returns a job ID at once |
| `agy_status` | State and short progress of a job |
| `agy_result` | Final answer, changed files, denied actions, token usage |
| `agy_continue` | Follow-up in the same conversation, using `conversation_id` |
| `agy_cancel` | Stop a job and its child processes |
| `agy_models` | List available models |

## Behaviour
- Tasks run in the background so that long work does not hit Claude Desktop's tool timeout. Keep job state on disk so it survives a restart.
- Use `--output-format json` or `stream-json`.
- In headless mode an action needing approval is denied and the run can still exit 0. Read stderr and report every denial. Never report such a run as a clean success.
- Keep tool results short (default cap about 4,000 characters) and save the full output to a log file whose path is returned.
- Desktop apps may not inherit the terminal's PATH, so find `agy` in the usual install locations and allow a configured path.

## Security (do not cut)
- Default mode is `plan`. Never use `--dangerously-skip-permissions` and offer no setting that turns it on.
- The user picks allowed workspace folders at install. Resolve real paths and reject anything outside them, including through symlinks.
- Start processes with an argument array, never through a shell. A prompt beginning with `-` must not be read as a flag.
- Use the sandbox option where the OS supports it. Limit run time and the number of jobs running at once.
- Treat `agy` output as data. Never log secrets.

## How to build: stages
Quota can run out at any moment, so work one stage at a time and keep every stage small.

| Stage | Build | Stage is done when |
|---|---|---|
| 0 | Checks, spec, plan, `git init`, handoff files | I approve the plan |
| 1 | `agy_health` | It reports found, version and sign-in state |
| 2 | `agy_start`, `agy_result`, security rules | Fake-`agy` tests pass, including path escapes and denials |
| 3 | status, cancel, continue, models | Tests pass, jobs survive a restart |
| 4 | Project resume (below) | A new conversation can continue from the files alone |
| 5 | `.mcpb` package, README, one real run | Install works on my machine |

At the end of each stage: run tests, update `PROGRESS.md`, commit, then stop and wait for me to say "continue". Commit after each working step inside a stage too.

## Handoff files (create in stage 0)
- `SPEC.md`: goal, scope, rules and security. Copy this whole prompt into it.
- `PROGRESS.md`: current stage, what is done, what is half done, the exact next step, decisions and why, known problems.

At the start of any session, read both files and `git log`, then continue from the next step. Never depend on earlier chat history.

## Context log (create in stage 0, never skip)
A backup so that another AI IDE, or a new session, can continue with no chat history.
- `CONTEXT_LOG.md`, append-only. For every turn record: date and time, my prompt word for word (including this first one), what you did, files changed, commands and test results, decisions and why, errors, and the next step.
- Write the prompt and intended step **before** starting work, and the outcome after. A sudden stop must still leave a trail.
- `AGENTS.md`: short start-here note for any AI tool: read `SPEC.md`, then `PROGRESS.md`, then the latest entries of `CONTEXT_LOG.md`, check `git status` and `git log`, then continue.
- Use plain Markdown, nothing specific to Antigravity.
- Replace passwords, keys and tokens with `[REDACTED]`. Keep the log out of public repositories.
- When the log gets long, keep it intact and keep the summary in `PROGRESS.md` current, so a new tool need not read it all.

The extension must do the same for my own projects: record every task prompt and result summary in `.c-connect/CONTEXT_LOG.md`, with the same redaction, and add `.c-connect/` to `.gitignore`.

## Project resume (a feature of the extension)
Work must survive quota running out, a closed app or a new conversation.
- Keep `PROGRESS.md` and a job log inside each workspace's `.c-connect/` folder. Update them before and after every task, so a sudden stop loses little.
- Add a tool `agy_resume`: it reads those files and the git status, then starts a new conversation with a short summary of goal, done, next and decisions.
- If `agy` reports a quota limit, save the state, show the message and any reset time, and stop. Do not retry in a loop.
- Do not switch, rotate, store or manage accounts, and do not try to get around quota limits.
- Never write secrets or tokens into these files.

## Done when
- I can double-click the `.mcpb`, choose a folder, and ask Claude "use Antigravity to plan a small to-do app" and get the answer back.
- Tests pass.
- A README in plain English covers install, sign-in, examples, limits and uninstall.
- You list what you did not test, including any OS you could not try, and any remaining risk.
```
