import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runBinary } from "./exec.js";
import type { JobRecord } from "./jobs.js";
import { redactSecrets } from "./redact.js";

const C_CONNECT_DIR = ".c-connect";

export function getWorkspaceStateDir(workspace: string): string {
  return path.join(workspace, C_CONNECT_DIR);
}

/**
 * Ensure `.c-connect/` is listed in `<workspace>/.gitignore`.
 */
export async function ensureCConnectGitignore(workspace: string): Promise<void> {
  const gitignorePath = path.join(workspace, ".gitignore");
  let existing = "";
  try {
    existing = await readFile(gitignorePath, "utf8");
  } catch {
    await writeFile(gitignorePath, ".c-connect/\n", "utf8");
    return;
  }

  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(".c-connect/") || lines.includes(".c-connect")) {
    return;
  }

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await writeFile(gitignorePath, `${existing}${prefix}.c-connect/\n`, "utf8");
}

/**
 * Extract a reset time / duration hint from a quota error message, if present.
 */
export function extractQuotaResetTime(message: string): string | null {
  const match = message.match(
    /(?:resets?\s+(?:at|in)\s+([^.,;\n]+)|try\s+again\s+in\s+([^.,;\n]+))/i
  );
  const captured = match?.[1] ?? match?.[2];
  return captured ? redactSecrets(captured.trim()) : null;
}

/**
 * Read the existing `## Goal` section from `<workspace>/.c-connect/PROGRESS.md`, if present.
 */
export async function readSavedGoal(workspace: string): Promise<string | null> {
  try {
    const content = await readFile(path.join(getWorkspaceStateDir(workspace), "PROGRESS.md"), "utf8");
    const match = content.match(/## Goal\s*\n([\s\S]*?)(?:\n## |\n*$)/);
    const extracted = match?.[1]?.trim();
    return extracted ? redactSecrets(extracted) : null;
  } catch {
    return null;
  }
}

/**
 * Record task start in `<workspace>/.c-connect/` (PROGRESS.md, CONTEXT_LOG.md, jobs.log)
 * before execution begins so a sudden stop or quota limit leaves a clean trail.
 */
export async function recordWorkspaceTaskStart(
  workspace: string,
  record: JobRecord,
  fullPrompt?: string
): Promise<void> {
  await ensureCConnectGitignore(workspace);
  const dir = getWorkspaceStateDir(workspace);
  await mkdir(dir, { recursive: true });

  const safeSummary = redactSecrets(record.promptSummary);
  const safeFullPrompt = redactSecrets((fullPrompt ?? record.promptSummary).trim());
  const goalBlock = record.goal ? redactSecrets(record.goal) : `- Latest task: ${safeSummary}`;

  const progressContent = [
    `# C.connect Workspace Progress`,
    ``,
    `## Goal`,
    goalBlock,
    ``,
    `## Done`,
    `- Started job \`${record.jobId}\` in \`${record.mode}\` mode at ${record.createdAt}.`,
    ``,
    `## Next`,
    `- Task is currently running. If interrupted, run \`agy_resume\` to continue from this state.`,
    ``,
    `## Decisions`,
    `- Mode: \`${record.mode}\`${record.model ? `, Model: \`${record.model}\`` : ""}`,
    `- Log: \`${record.logPath}\``,
    ``,
  ].join("\n");

  await writeFile(path.join(dir, "PROGRESS.md"), progressContent, "utf8");

  const logEntry = [
    `## ${record.createdAt} — Job ${record.jobId} (START)`,
    `- Mode: \`${record.mode}\``,
    `- Prompt: ${safeFullPrompt}`,
    ``,
  ].join("\n");
  await appendFile(path.join(dir, "CONTEXT_LOG.md"), `${logEntry}\n`, "utf8");

  await appendFile(
    path.join(dir, "jobs.log"),
    `[${record.createdAt}] START job=${record.jobId} mode=${record.mode} prompt=${JSON.stringify(safeSummary)}\n`,
    "utf8"
  );
}

/**
 * Update `<workspace>/.c-connect/` after a task finishes, fails, is cancelled, or hits a quota limit.
 */
export async function recordWorkspaceTaskEnd(workspace: string, record: JobRecord): Promise<void> {
  const dir = getWorkspaceStateDir(workspace);
  await mkdir(dir, { recursive: true });

  const safeSummary = redactSecrets(record.promptSummary);
  const goalBlock = record.goal ? redactSecrets(record.goal) : `- Latest task: ${safeSummary}`;
  const safeAnswer = redactSecrets(record.answer).slice(0, 600);
  const safeError = record.error ? redactSecrets(record.error) : null;
  const safeQuota = record.quotaMessage ? redactSecrets(record.quotaMessage) : null;
  const finishedAt = record.finishedAt ?? new Date().toISOString();

  let nextStep = "Task completed. Start a follow-up with `agy_continue` or a new task with `agy_start`.";
  if (record.status === "quota_exceeded") {
    const reset = safeQuota ? extractQuotaResetTime(safeQuota) : null;
    nextStep = `Stopped due to quota limit${reset ? ` (reset: ${reset})` : ""}. Wait for quota reset, then run \`agy_resume\`.`;
  } else if (record.status === "completed_with_denials") {
    nextStep = `Completed with ${record.deniedActions.length} denied action(s). Review denials and continue if needed.`;
  } else if (record.status === "failed" || record.status === "cancelled") {
    nextStep = `Task ended with status \`${record.status}\`. Run \`agy_resume\` to continue from saved state.`;
  }

  const progressLines = [
    `# C.connect Workspace Progress`,
    ``,
    `## Goal`,
    goalBlock,
    ``,
    `## Done`,
    `- Job \`${record.jobId}\` finished with status \`${record.status}\` at ${finishedAt}.`,
    record.conversationId ? `- Conversation ID: \`${record.conversationId}\`` : `- Conversation ID: none`,
    record.changedFiles.length > 0 ? `- Changed files: ${record.changedFiles.join(", ")}` : `- Changed files: none recorded`,
    safeAnswer ? `- Result summary: ${safeAnswer.replace(/\s+/g, " ").trim()}` : `- Result summary: (none)`,
    ``,
    `## Next`,
    `- ${nextStep}`,
    ``,
    `## Decisions`,
    `- Mode: \`${record.mode}\`${record.model ? `, Model: \`${record.model}\`` : ""}`,
    safeQuota ? `- Quota notice: ${safeQuota}` : null,
    safeError ? `- Error: ${safeError}` : null,
    record.deniedActions.length > 0
      ? `- Denied actions: ${record.deniedActions.map((d) => redactSecrets(d)).join(" | ")}`
      : null,
    `- Full log: \`${record.logPath}\``,
    ``,
  ].filter((l): l is string => l !== null);

  await writeFile(path.join(dir, "PROGRESS.md"), progressLines.join("\n"), "utf8");

  const contextLines = [
    `## ${finishedAt} — Job ${record.jobId} (${record.status.toUpperCase()})`,
    `- Conversation ID: ${record.conversationId ?? "none"}`,
    safeQuota ? `- Quota: ${safeQuota}` : null,
    safeError ? `- Error: ${safeError}` : null,
    record.deniedActions.length > 0
      ? `- Denied actions: ${record.deniedActions.map((d) => redactSecrets(d)).join("; ")}`
      : null,
    `- Summary: ${safeAnswer ? safeAnswer.replace(/\s+/g, " ").trim() : "(no response)"}`,
    `- Log: ${record.logPath}`,
    ``,
  ].filter((l): l is string => l !== null);

  await appendFile(path.join(dir, "CONTEXT_LOG.md"), `${contextLines.join("\n")}\n`, "utf8");
  await appendFile(
    path.join(dir, "jobs.log"),
    `[${finishedAt}] END job=${record.jobId} status=${record.status} conversation=${record.conversationId ?? "none"}\n`,
    "utf8"
  );
}

async function readTail(filePath: string, maxChars: number): Promise<string> {
  try {
    const content = await readFile(filePath, "utf8");
    const redacted = redactSecrets(content).trim();
    if (redacted.length <= maxChars) return redacted;
    return redacted.slice(-maxChars);
  } catch {
    return "";
  }
}

export interface ResumeContext {
  hasSavedState: boolean;
  prompt: string;
  gitStatusSummary: string;
}

/**
 * Read `<workspace>/.c-connect/` files and `git status` to build a concise resume prompt
 * for a brand-new Antigravity conversation.
 */
export async function buildWorkspaceResumeContext(
  workspace: string,
  extraInstruction?: string
): Promise<ResumeContext> {
  const dir = getWorkspaceStateDir(workspace);
  const progress = await readTail(path.join(dir, "PROGRESS.md"), 1500);
  const contextLog = await readTail(path.join(dir, "CONTEXT_LOG.md"), 1500);
  const jobsLog = await readTail(path.join(dir, "jobs.log"), 600);

  const gitRes = await runBinary("git", ["status", "--short"], {
    cwd: workspace,
    timeoutMs: 5000,
  });
  const gitStatusSummary =
    gitRes.exitCode === 0
      ? redactSecrets(gitRes.stdout.trim()) || "(clean working tree)"
      : "(not a git repository or git unavailable)";

  const hasSavedState = Boolean(progress || contextLog || jobsLog);

  const parts = [
    `Resume work in this workspace using the saved project state below.`,
    ``,
    `### Saved PROGRESS.md`,
    progress || "(no .c-connect/PROGRESS.md found)",
    ``,
    `### Recent .c-connect/CONTEXT_LOG.md`,
    contextLog || "(no .c-connect/CONTEXT_LOG.md found)",
    ``,
    `### Git Status`,
    gitStatusSummary,
  ];

  if (jobsLog) {
    parts.push("", "### Recent .c-connect/jobs.log", jobsLog);
  }

  if (extraInstruction && extraInstruction.trim()) {
    parts.push("", "### Additional Instruction", redactSecrets(extraInstruction.trim()));
  }

  parts.push(
    "",
    "Summarize Goal, Done, Next, and Decisions briefly, then continue with the next step."
  );

  return {
    hasSavedState,
    prompt: parts.join("\n"),
    gitStatusSummary,
  };
}
