# C.connect
> Unofficial project, not affiliated with or endorsed by Anthropic or Google.

**Download:** get `C.connect.mcpb` from the [latest release](https://github.com/Aaravjain2008/C.connect/releases/latest). Tested on macOS (Apple Silicon) only.
**C.connect** is a local Claude Desktop extension (`.mcpb`) that lets you delegate coding and planning tasks to the official **Antigravity CLI (`agy`)** directly from a Claude Desktop chat.

It runs locally over `stdio` only—no network ports, no web dashboard, no database, and no extra accounts.

---

## 1. Install

1. Make sure **Claude Desktop** and the official **Antigravity CLI (`agy`)** are installed on the same computer.
2. Double-click **`C.connect.mcpb`** (or drag it into **Claude Desktop → Settings → Extensions**).
3. When prompted during setup:
   - Choose one or more **Allowed Workspace Folders**. C.connect will refuse to run in any folder outside these roots (including through symlinks).
   - *(Optional)* Leave **Antigravity CLI Path** blank unless `agy` is installed in a custom location.

---

## 2. Sign In to Antigravity (`agy`)

C.connect never asks for your password or stores OAuth tokens. It uses your existing `agy` CLI session.

If you have not installed or signed in to `agy` yet:

- **macOS / Linux**:
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  agy login
  ```
- **Windows (PowerShell)**:
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  agy login
  ```

You can verify at any time in Claude Desktop by asking: *"Check Antigravity health with agy_health."*

---

## 3. Examples

- **Plan a project** *(default `plan` mode — read-only, safest)*:
  > "Use Antigravity to plan a small to-do app in `/Users/you/projects/todo`."
- **Check progress / get the result**:
  > "Check the status of that job, then show me the result."
- **Continue the same conversation**:
  > "Continue that Antigravity conversation and ask it to break step 1 into tasks."
- **Allow file edits** *(explicit `accept-edits` mode)*:
  > "Run Antigravity in `accept-edits` mode to create the initial files."
- **Resume after a break or quota reset**:
  > "Use `agy_resume` on `/Users/you/projects/todo` to pick up where we left off."

---

## 4. Supervisor Mode (Claude Audits Antigravity's Work)

C.connect includes **Supervisor mode**, where Claude reviews the code Antigravity just wrote or changed—with no zip uploads and without requiring `git`:

- **How it works**: Before and after each job, C.connect snapshots your workspace and records added, modified, and deleted files. When you fetch a job result (`agy_result`), Claude is instructed to call `agy_changes`, review only the changed files by default, and report any problems by severity with file and line numbers (plus what was not checked).
- **Read-only inspection**: Claude can also inspect project structure (`agy_list_files`) or read specific files in pages (`agy_read_file`) when extra context is needed. Claude **never edits files directly**.
- **Fixes (max 2 rounds)**: Claude reports its findings first. It only sends fix instructions back to Antigravity through `agy_continue` if you approve, or if you explicitly enabled `auto_fix` for that task—capped at **2 fix rounds** per task.
- **What gets sent to Claude**: Changed file diffs (and any files Claude reads) are sent to Claude for review. C.connect automatically excludes `.env` files, keys, certificates, credential files, `.git`, `.c-connect`, and `node_modules`, skips binary files, caps sizes, and redacts common secrets.
- **Claude usage**: Because Claude reads diffs and code to audit them, Supervisor mode **uses more of your Claude limit** than simply delegating a task without review.
- **Important limits**:
  - **An audit is a code review, not proof the code works.** Always run your own tests and verify behavior before trusting changes.
  - **It only runs while you are chatting.** Claude cannot audit or send fixes in the background after you close the chat.

---

## 5. Limits & Safety

- **Default `plan` mode**: Every run passes `--mode plan` (or `accept-edits` if you request it). `--dangerously-skip-permissions` is never used.
- **OS sandbox**: Runs `agy` with `--sandbox` enabled.
- **Headless denials**: If an action needs interactive approval in headless mode, `agy` may deny it and still exit `0`. C.connect reads `stderr` and reports every denial clearly (`completed_with_denials`) instead of marking the run a clean success.
- **Short responses for Claude's free plan**: Tool results are capped at ~4,000 characters. Full redacted logs are saved to `~/.c-connect/jobs/<job_id>.log`.
- **Concurrency & runtime**: Defaults to at most 2 concurrent jobs and 600 seconds per run.
- **Quota limits**: If `agy` reports a quota limit, C.connect saves the state, shows the message and any reset time, and stops without retrying in a loop.
- **Workspace logs**: C.connect saves a redacted task trail in `<workspace>/.c-connect/` (`PROGRESS.md`, `CONTEXT_LOG.md`, `jobs.log`) and automatically adds `.c-connect/` to `<workspace>/.gitignore`.

---

## 6. Uninstall

1. Open **Claude Desktop → Settings → Extensions**.
2. Find **C.connect** and click **Uninstall** (or **Remove**).
3. *(Optional)* Remove local job logs:
   ```bash
   rm -rf ~/.c-connect
   ```
   And remove `.c-connect/` inside any workspace folder if you no longer need resume history.
