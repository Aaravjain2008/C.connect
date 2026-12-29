# PROGRESS.md

## Current Stage
**Stage D Complete (Supervisor Mode v0.2.0)**: Updated `README.md`, bumped version to `0.2.0`, rebuilt `C.connect.mcpb`, ran pre-publish privacy/secret scan on all tracked files, and verified `36/36` tests passing.

## What Is Done
- **Stages 0–5 + Post-Review Fixes**: Complete (`29/29` tests).
- **Stage A (Supervisor Mode)**: Exclusions, binary detection, `realpath` validation, paginated reader, snapshot & diff engine (`src/supervisor.ts`), PEM redaction (`src/redact.ts`), `test/stageA.test.ts` (`33/33` tests).
- **Stage B (Supervisor Mode)**: Pre/post job snapshots & diff persistence, `getJobChanges`, `autoFix` & `fixRound` (max 2), `auditInstruction`, `test/stageB.test.ts` (`35/35` tests).
- **Stage C (Supervisor Mode)**: Registered `agy_changes`, `agy_list_files`, `agy_read_file`, added `SUPERVISOR_INSTRUCTIONS`, updated `agy_start`/`agy_result`/`agy_continue` and `manifest.json`, `test/stageC.test.ts` (`36/36` tests).
- **Stage D (Supervisor Mode)**:
  - `README.md`: Added plain-English **Supervisor Mode** section covering how it works, file contents sent to Claude, higher Claude limit usage, audit ≠ proof the code works, and only running while chatting.
  - Bumped version `0.1.0` -> `0.2.0` in `package.json`, `manifest.json`, and `src/index.ts`.
  - Rebuilt `C.connect.mcpb` (`3.8MB`, `0` prod vulnerabilities).
  - Pre-publish scan of all 28 git-tracked files: no personal email, no `/Users/you` home path, and no real secrets found (only synthetic test fixtures).

## What Is Half Done / Blocked
- None.

## Exact Next Step
Await user review before pushing or publishing.

## Decisions and Why
- **Pass `${user_config.allowed_workspaces}` in `mcp_config.args`**: `@anthropic-ai/mcpb`'s `replaceVariables` expands array variables into individual arguments inside `args`, whereas `env` values are strings.
- **Ignore `${...}` placeholders in `agy_path` and `argv`**: Ensures an unexpanded template string never blocks fallback discovery of `agy` on `PATH` or standard locations.

## Known Problems / Risks
- **Untested OSes**: Windows and Linux were not tested (only macOS ARM64).
- **Untested GUI install**: Double-clicking `C.connect.mcpb` inside the Claude Desktop GUI was not executed here.
- **Unsigned `.mcpb`**: `C.connect.mcpb` is unsigned (`WARNING: Not signed` from `mcpb info`).
