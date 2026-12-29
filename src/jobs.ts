import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findAgyBinary, sanitizeConfiguredAgyPath } from "./agyPath.js";
import { redactSecrets } from "./redact.js";
import { parseAllowedWorkspaces, validateWorkspacePath } from "./security.js";
import {
  computeWorkspaceDiff,
  snapshotWorkspace,
  type WorkspaceDiffReport,
  type WorkspaceSnapshot,
} from "./supervisor.js";
import {
  buildWorkspaceResumeContext,
  extractQuotaResetTime,
  readSavedGoal,
  recordWorkspaceTaskEnd,
  recordWorkspaceTaskStart,
} from "./workspaceState.js";

export const AUDIT_REQUIRED_INSTRUCTION =
  "Audit required: call agy_changes, review the code, report problems by severity with file and line, and say what was not checked.";

export const MAX_FIX_ROUNDS = 2;

export type AgyMode = "plan" | "accept-edits";

export type JobStatus =
  | "running"
  | "completed"
  | "completed_with_denials"
  | "failed"
  | "cancelled"
  | "quota_exceeded";

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface JobRecord {
  jobId: string;
  conversationId: string | null;
  workspace: string;
  mode: AgyMode;
  model: string | null;
  promptSummary: string;
  goal?: string;
  status: JobStatus;
  pid: number | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  answer: string;
  changedFiles: string[];
  deniedActions: string[];
  quotaMessage: string | null;
  usage: TokenUsage | null;
  progressNote: string;
  error: string | null;
  logPath: string;
  autoFix?: boolean;
  fixRound?: number;
  changesPath?: string;
}

export interface JobManagerConfig {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  configuredAgyPath?: string;
  allowedWorkspaces?: string[];
  maxConcurrentJobs?: number;
  maxRuntimeSeconds?: number;
  resultCapChars?: number;
  sandbox?: boolean;
}

export interface StartJobInput {
  prompt: string;
  workspace: string;
  mode?: AgyMode;
  model?: string;
  conversationId?: string;
  goal?: string;
  autoFix?: boolean;
  isFixRound?: boolean;
}

export interface StartJobResult {
  ok: boolean;
  jobId?: string;
  status?: JobStatus;
  workspace?: string;
  mode?: AgyMode;
  logPath?: string;
  error?: string;
}

export interface JobResultResponse {
  ok: boolean;
  jobId: string;
  conversationId: string | null;
  status: JobStatus;
  workspace: string;
  mode: AgyMode;
  answer: string;
  truncated: boolean;
  changedFiles: string[];
  deniedActions: string[];
  quotaMessage: string | null;
  quotaResetTime: string | null;
  usage: TokenUsage | null;
  error: string | null;
  logPath: string;
  exitCode: number | null;
  autoFix: boolean;
  fixRound: number;
  maxFixRounds: number;
  auditInstruction: string;
}

export interface JobChangesResponse {
  ok: boolean;
  jobId: string;
  workspace?: string;
  status?: JobStatus;
  diff?: WorkspaceDiffReport;
  error?: string;
}

export interface JobStatusResponse {
  ok: boolean;
  jobId: string;
  status: JobStatus;
  progressNote: string;
  elapsedSeconds: number;
  conversationId: string | null;
  workspace: string;
  mode: AgyMode;
  deniedActionsCount: number;
  logPath: string;
}

export interface CancelJobResponse {
  ok: boolean;
  jobId: string;
  status?: JobStatus;
  message: string;
}

const DENIAL_PATTERN = /\b(denied|permission denied|requires approval|approval required|not allowed|blocked by|rejected)\b/i;
const QUOTA_PATTERN = /\b(quota|rate limit|limit reached|resource exhausted|resets? (?:at|in))\b/i;

export function buildAgyArgs(options: {
  mode: AgyMode;
  model?: string;
  conversationId?: string;
  maxRuntimeSeconds: number;
  sandbox: boolean;
}): string[] {
  const args: string[] = [
    "--mode",
    options.mode,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--print-timeout",
    `${options.maxRuntimeSeconds}s`,
  ];

  if (options.sandbox) {
    args.push("--sandbox");
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.conversationId) {
    args.push("--conversation", options.conversationId);
  }

  return args;
}

export function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: text.slice(0, maxChars) + "\n\n[Output truncated. See full log file for complete details.]",
    truncated: true,
  };
}

export class JobManager {
  private readonly stateDir: string;
  private readonly jobsDir: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly configuredAgyPath?: string;
  private readonly allowedWorkspaces: string[];
  private readonly maxConcurrentJobs: number;
  private readonly maxRuntimeSeconds: number;
  private readonly resultCapChars: number;
  private readonly sandbox: boolean;
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private readonly completionPromises = new Map<string, Promise<void>>();
  private readonly cancelledJobs = new Set<string>();

  constructor(config: JobManagerConfig = {}) {
    this.env = config.env ?? process.env;
    this.stateDir = config.stateDir ?? this.env.C_CONNECT_STATE_DIR ?? path.join(os.homedir(), ".c-connect");
    this.jobsDir = path.join(this.stateDir, "jobs");
    this.configuredAgyPath = sanitizeConfiguredAgyPath(
      config.configuredAgyPath ?? this.env.C_CONNECT_AGY_PATH ?? this.env.AGY_PATH
    );
    this.allowedWorkspaces =
      config.allowedWorkspaces ?? parseAllowedWorkspaces(this.env.C_CONNECT_ALLOWED_WORKSPACES);
    this.maxConcurrentJobs =
      config.maxConcurrentJobs ?? (Number(this.env.C_CONNECT_MAX_CONCURRENT_JOBS) || 2);
    this.maxRuntimeSeconds =
      config.maxRuntimeSeconds ?? (Number(this.env.C_CONNECT_MAX_RUNTIME_SECONDS) || 600);
    this.resultCapChars =
      config.resultCapChars ?? (Number(this.env.C_CONNECT_RESULT_CAP_CHARS) || 4000);
    this.sandbox = config.sandbox ?? true;
  }

  private jobMetaPath(jobId: string): string {
    return path.join(this.jobsDir, `${jobId}.json`);
  }

  private jobLogPath(jobId: string): string {
    return path.join(this.jobsDir, `${jobId}.log`);
  }

  private jobChangesPath(jobId: string): string {
    return path.join(this.jobsDir, `${jobId}.changes.json`);
  }

  private async findLatestJobForConversation(conversationId: string): Promise<JobRecord | null> {
    try {
      const files = await readdir(this.jobsDir);
      let latest: JobRecord | null = null;
      for (const file of files) {
        if (!file.endsWith(".json") || file.endsWith(".changes.json")) continue;
        try {
          const raw = await readFile(path.join(this.jobsDir, file), "utf8");
          const rec = JSON.parse(raw) as JobRecord;
          if (rec.conversationId === conversationId) {
            if (!latest || rec.createdAt > latest.createdAt) {
              latest = rec;
            }
          }
        } catch {
          // Ignore malformed files
        }
      }
      return latest;
    } catch {
      return null;
    }
  }

  private async ensureJobsDir(): Promise<void> {
    await mkdir(this.jobsDir, { recursive: true });
  }

  private async saveJobRecord(record: JobRecord): Promise<void> {
    await this.ensureJobsDir();
    record.updatedAt = new Date().toISOString();
    await writeFile(this.jobMetaPath(record.jobId), JSON.stringify(record, null, 2), "utf8");
  }

  async loadJobRecord(jobId: string): Promise<JobRecord | null> {
    try {
      const raw = await readFile(this.jobMetaPath(jobId), "utf8");
      return JSON.parse(raw) as JobRecord;
    } catch {
      return null;
    }
  }

  private async countRunningJobs(): Promise<number> {
    await this.ensureJobsDir();
    const files = await readdir(this.jobsDir);
    let running = 0;
    for (const file of files) {
      if (!file.endsWith(".json") || file.endsWith(".changes.json")) continue;
      const rec = await this.loadJobRecord(file.slice(0, -5));
      if (rec && rec.status === "running") {
        // Verify process is still alive if we own it, or via kill(pid, 0)
        if (this.activeProcesses.has(rec.jobId)) {
          running++;
        } else if (rec.pid) {
          try {
            process.kill(rec.pid, 0);
            running++;
          } catch {
            // Stale running state from a prior crashed server
          }
        }
      }
    }
    return running;
  }

  async startJob(input: StartJobInput): Promise<StartJobResult> {
    if (!input.prompt || !input.prompt.trim()) {
      return { ok: false, error: "Prompt is required." };
    }

    const mode: AgyMode = input.mode ?? "plan";
    if (mode !== "plan" && mode !== "accept-edits") {
      return { ok: false, error: `Unsupported mode "${String(mode)}". Allowed: "plan" or "accept-edits".` };
    }

    const workspaceCheck = await validateWorkspacePath(input.workspace, this.allowedWorkspaces);
    if (!workspaceCheck.allowed || !workspaceCheck.resolvedPath) {
      return { ok: false, error: workspaceCheck.reason ?? "Invalid workspace." };
    }

    const agy = await findAgyBinary({
      configuredPath: this.configuredAgyPath,
      env: this.env,
    });
    if (!agy.found || !agy.path) {
      return { ok: false, error: agy.error ?? "agy CLI not found." };
    }

    const runningCount = await this.countRunningJobs();
    if (runningCount >= this.maxConcurrentJobs) {
      return {
        ok: false,
        error: `Maximum concurrent jobs (${this.maxConcurrentJobs}) reached. Wait for a running job to finish or cancel one.`,
      };
    }

    let prevAutoFix = false;
    let prevFixRound = 0;
    if (input.conversationId) {
      const prevJob = await this.findLatestJobForConversation(input.conversationId);
      if (prevJob) {
        prevAutoFix = Boolean(prevJob.autoFix);
        prevFixRound = prevJob.fixRound ?? 0;
      }
    }

    const autoFix = input.autoFix ?? prevAutoFix;
    const fixRound = input.isFixRound ? prevFixRound + 1 : prevFixRound;
    if (input.isFixRound && fixRound > MAX_FIX_ROUNDS) {
      return {
        ok: false,
        error: `Maximum fix rounds (${MAX_FIX_ROUNDS}) reached for this conversation. Report remaining findings to the user instead of sending more fixes.`,
      };
    }

    const jobId = randomUUID();
    const logPath = this.jobLogPath(jobId);
    const changesPath = this.jobChangesPath(jobId);
    const now = new Date().toISOString();

    const promptSummary = redactSecrets(input.prompt.trim()).slice(0, 200);
    const record: JobRecord = {
      jobId,
      conversationId: input.conversationId ?? null,
      workspace: workspaceCheck.resolvedPath,
      mode,
      model: input.model ?? null,
      promptSummary,
      goal: input.goal ? redactSecrets(input.goal) : `- Latest task: ${promptSummary}`,
      status: "running",
      pid: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      exitCode: null,
      answer: "",
      changedFiles: [],
      deniedActions: [],
      quotaMessage: null,
      usage: null,
      progressNote: "Starting agy headless session...",
      error: null,
      logPath,
      autoFix,
      fixRound,
      changesPath,
    };

    await this.saveJobRecord(record);
    await recordWorkspaceTaskStart(record.workspace, record, input.prompt);

    let beforeSnapshot: WorkspaceSnapshot | null = null;
    try {
      beforeSnapshot = await snapshotWorkspace(workspaceCheck.resolvedPath, this.allowedWorkspaces);
    } catch {
      // Non-fatal if snapshot fails; changes will be omitted
    }

    const args = buildAgyArgs({
      mode,
      model: input.model,
      conversationId: input.conversationId,
      maxRuntimeSeconds: this.maxRuntimeSeconds,
      sandbox: this.sandbox,
    });

    const logStream = createWriteStream(logPath, { flags: "a" });
    logStream.write(`[C.connect] job=${jobId} workspace=${record.workspace} mode=${mode}\n`);

    const child = spawn(agy.path, args, {
      cwd: record.workspace,
      env: this.env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });

    record.pid = child.pid ?? null;
    await this.saveJobRecord(record);
    this.activeProcesses.set(jobId, child);

    // Send prompt over stdin NDJSON so prompts starting with `-` are never parsed as flags
    const userEvent = JSON.stringify({
      event: "user",
      message: { content: input.prompt },
    });
    child.stdin.write(`${userEvent}\n`);
    child.stdin.end();

    const completionPromise = this.attachProcessListeners(child, record, logStream, beforeSnapshot);
    this.completionPromises.set(jobId, completionPromise);

    return {
      ok: true,
      jobId,
      status: record.status,
      workspace: record.workspace,
      mode: record.mode,
      logPath,
    };
  }

  private attachProcessListeners(
    child: ChildProcess,
    record: JobRecord,
    logStream: ReturnType<typeof createWriteStream>,
    beforeSnapshot: WorkspaceSnapshot | null
  ): Promise<void> {
    return new Promise((resolve) => {
      let stdoutBuf = "";
      let stderrBuf = "";
      const streamedAnswerChunks: string[] = [];
      const changedFilesSet = new Set<string>();
      const deniedActionsSet = new Set<string>();
      let settled = false;

      const watchdog = setTimeout(() => {
        if (!settled) {
          record.error = `Job exceeded maximum runtime of ${this.maxRuntimeSeconds}s and was terminated.`;
          logStream.write(`[C.connect] ${record.error}\n`);
          child.kill("SIGTERM");
          setTimeout(() => {
            if (!settled) child.kill("SIGKILL");
          }, 2000).unref();
        }
      }, (this.maxRuntimeSeconds + 5) * 1000);
      watchdog.unref();

      const processStdoutLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const safeLine = redactSecrets(trimmed);
        logStream.write(`[stdout] ${safeLine}\n`);

        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof parsed.conversation_id === "string" && !record.conversationId) {
            record.conversationId = parsed.conversation_id;
          }

          if (parsed.event === "step_update" && parsed.step_update && typeof parsed.step_update === "object") {
            const su = parsed.step_update as Record<string, unknown>;
            if (typeof su.conversation_id === "string") {
              record.conversationId = su.conversation_id;
            }
            if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
              streamedAnswerChunks.push(su.text_delta);
              record.progressNote = "Receiving agent response...";
            } else if (typeof su.step_type === "string") {
              record.progressNote = `Step: ${su.step_type} (${String(su.state ?? "")})`;
            }
            if (su.denied === true || su.status === "DENIED") {
              deniedActionsSet.add(redactSecrets(JSON.stringify(su)));
            }
            if (typeof su.file_path === "string") {
              changedFilesSet.add(su.file_path);
            }
          }

          if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
            const res = parsed.result as Record<string, unknown>;
            if (typeof res.conversation_id === "string") {
              record.conversationId = res.conversation_id;
            }
            if (typeof res.response === "string" && res.response.length > 0) {
              record.answer = redactSecrets(res.response);
            }
            if (typeof res.error === "string" && res.error.length > 0) {
              const safeErr = redactSecrets(res.error);
              record.error = safeErr;
              if (QUOTA_PATTERN.test(safeErr)) {
                record.quotaMessage = safeErr;
              }
              if (DENIAL_PATTERN.test(safeErr)) {
                deniedActionsSet.add(safeErr);
              }
            }
            if (res.usage && typeof res.usage === "object") {
              record.usage = res.usage as TokenUsage;
            }
            if (Array.isArray(res.changed_files)) {
              for (const f of res.changed_files) {
                if (typeof f === "string") changedFilesSet.add(f);
              }
            }
          }
        } catch {
          // Non-JSON stdout line
        }
      };

      const processStderrLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const safeLine = redactSecrets(trimmed);
        logStream.write(`[stderr] ${safeLine}\n`);

        if (DENIAL_PATTERN.test(safeLine)) {
          deniedActionsSet.add(safeLine);
        }
        if (QUOTA_PATTERN.test(safeLine)) {
          record.quotaMessage = safeLine;
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBuf += chunk.toString("utf8");
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          processStdoutLine(line);
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? "";
        for (const line of lines) {
          processStderrLine(line);
        }
      });

      const finalize = async (code: number | null, spawnErr?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        this.activeProcesses.delete(record.jobId);

        if (stdoutBuf.trim()) processStdoutLine(stdoutBuf);
        if (stderrBuf.trim()) processStderrLine(stderrBuf);

        if (!record.answer && streamedAnswerChunks.length > 0) {
          record.answer = redactSecrets(streamedAnswerChunks.join(""));
        }

        if (beforeSnapshot) {
          try {
            const afterSnapshot = await snapshotWorkspace(record.workspace, this.allowedWorkspaces);
            const diffReport = computeWorkspaceDiff(beforeSnapshot, afterSnapshot);
            await this.ensureJobsDir();
            const cPath = record.changesPath ?? this.jobChangesPath(record.jobId);
            await writeFile(cPath, JSON.stringify(diffReport, null, 2), "utf8");
            for (const f of [...diffReport.added, ...diffReport.modified, ...diffReport.deleted]) {
              changedFilesSet.add(f);
            }
          } catch {
            // Non-fatal if workspace was removed or unreadable
          }
        }

        record.changedFiles = Array.from(changedFilesSet);
        record.deniedActions = Array.from(deniedActionsSet);
        record.exitCode = code;
        record.finishedAt = new Date().toISOString();

        if (spawnErr) {
          record.status = "failed";
          record.error = redactSecrets(spawnErr.message);
        } else if (this.cancelledJobs.has(record.jobId) || record.status === "cancelled") {
          record.status = "cancelled";
        } else if (record.deniedActions.length > 0) {
          // Never report a run with denied actions as a clean success, even if exit code is 0
          record.status = "completed_with_denials";
          if (code === 0 && !record.error) {
            record.quotaMessage = null;
          }
        } else if (code === 0 && !record.error) {
          record.status = "completed";
          record.quotaMessage = null;
        } else if (record.quotaMessage) {
          record.status = "quota_exceeded";
        } else {
          record.status = "failed";
          if (!record.error) {
            record.error = `agy exited with code ${code ?? "unknown"}.`;
          }
        }

        record.progressNote = `Finished (${record.status}).`;
        logStream.write(`[C.connect] finished status=${record.status} exitCode=${code}\n`);
        logStream.end();

        await this.saveJobRecord(record);
        try {
          await recordWorkspaceTaskEnd(record.workspace, record);
        } catch {
          // Non-fatal if workspace was removed
        }
        resolve();
      };

      child.on("error", (err) => {
        void finalize(null, err);
      });

      child.on("close", (code) => {
        void finalize(code);
      });
    });
  }

  async waitForJob(jobId: string): Promise<void> {
    const p = this.completionPromises.get(jobId);
    if (p) {
      await p;
    }
  }

  private async reconcileIfStale(record: JobRecord): Promise<JobRecord> {
    if (record.status !== "running" || this.activeProcesses.has(record.jobId)) {
      return record;
    }

    let alive = false;
    if (record.pid) {
      try {
        process.kill(record.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    }

    if (!alive) {
      record.status = "failed";
      record.finishedAt = record.finishedAt ?? new Date().toISOString();
      record.error = record.error ?? "Job process is no longer running (server may have restarted).";
      record.progressNote = "Process exited unexpectedly.";
      await this.saveJobRecord(record);
    }

    return record;
  }

  async getJobStatus(jobId: string): Promise<JobStatusResponse | { ok: false; error: string }> {
    const loaded = await this.loadJobRecord(jobId);
    if (!loaded) {
      return { ok: false, error: `Job not found: ${jobId}` };
    }
    const record = await this.reconcileIfStale(loaded);
    const startMs = Date.parse(record.createdAt);
    const endMs = record.finishedAt ? Date.parse(record.finishedAt) : Date.now();
    const elapsedSeconds = Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.max(0, Math.round((endMs - startMs) / 1000))
      : 0;

    return {
      ok: true,
      jobId: record.jobId,
      status: record.status,
      progressNote: record.progressNote,
      elapsedSeconds,
      conversationId: record.conversationId,
      workspace: record.workspace,
      mode: record.mode,
      deniedActionsCount: record.deniedActions.length,
      logPath: record.logPath,
    };
  }

  async cancelJob(jobId: string): Promise<CancelJobResponse> {
    const loaded = await this.loadJobRecord(jobId);
    if (!loaded) {
      return { ok: false, jobId, message: `Job not found: ${jobId}` };
    }
    const record = await this.reconcileIfStale(loaded);
    if (record.status !== "running") {
      return {
        ok: false,
        jobId,
        status: record.status,
        message: `Job is already ${record.status}.`,
      };
    }

    this.cancelledJobs.add(jobId);
    const pid = this.activeProcesses.get(jobId)?.pid ?? record.pid;

    if (pid) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { shell: false, stdio: "ignore" });
      } else {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // Process may have already exited
          }
        }
        setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // Ignore
            }
          }
        }, 1500).unref();
      }
    }

    record.status = "cancelled";
    record.finishedAt = new Date().toISOString();
    record.progressNote = "Cancelled by user.";
    await this.saveJobRecord(record);

    return {
      ok: true,
      jobId,
      status: "cancelled",
      message: "Job cancellation requested.",
    };
  }

  async getJobResult(jobId: string): Promise<JobResultResponse | { ok: false; error: string }> {
    const loaded = await this.loadJobRecord(jobId);
    if (!loaded) {
      return { ok: false, error: `Job not found: ${jobId}` };
    }
    const record = await this.reconcileIfStale(loaded);

    const capped = capText(record.answer, this.resultCapChars);

    return {
      ok: record.status === "completed",
      jobId: record.jobId,
      conversationId: record.conversationId,
      status: record.status,
      workspace: record.workspace,
      mode: record.mode,
      answer: capped.text,
      truncated: capped.truncated,
      changedFiles: record.changedFiles,
      deniedActions: record.deniedActions,
      quotaMessage: record.quotaMessage,
      quotaResetTime: record.quotaMessage ? extractQuotaResetTime(record.quotaMessage) : null,
      usage: record.usage,
      error: record.error,
      logPath: record.logPath,
      exitCode: record.exitCode,
      autoFix: Boolean(record.autoFix),
      fixRound: record.fixRound ?? 0,
      maxFixRounds: MAX_FIX_ROUNDS,
      auditInstruction: AUDIT_REQUIRED_INSTRUCTION,
    };
  }

  async getJobChanges(jobId: string): Promise<JobChangesResponse> {
    const loaded = await this.loadJobRecord(jobId);
    if (!loaded) {
      return { ok: false, jobId, error: `Job not found: ${jobId}` };
    }
    const record = await this.reconcileIfStale(loaded);

    const workspaceCheck = await validateWorkspacePath(record.workspace, this.allowedWorkspaces);
    if (!workspaceCheck.allowed) {
      return {
        ok: false,
        jobId,
        error: workspaceCheck.reason ?? "Workspace is no longer in allowed workspaces.",
      };
    }

    if (record.status === "running") {
      return {
        ok: false,
        jobId,
        workspace: record.workspace,
        status: record.status,
        error: "Job is still running. Wait for it to finish before calling agy_changes.",
      };
    }

    const cPath = record.changesPath ?? this.jobChangesPath(jobId);
    try {
      const raw = await readFile(cPath, "utf8");
      const diff = JSON.parse(raw) as WorkspaceDiffReport;
      return {
        ok: true,
        jobId,
        workspace: record.workspace,
        status: record.status,
        diff,
      };
    } catch {
      return {
        ok: false,
        jobId,
        workspace: record.workspace,
        status: record.status,
        error: "No change snapshot recorded for this job.",
      };
    }
  }

  async resumeWorkspace(input: {
    workspace: string;
    mode?: AgyMode;
    model?: string;
    instruction?: string;
  }): Promise<StartJobResult & { hasSavedState?: boolean; gitStatusSummary?: string }> {
    const workspaceCheck = await validateWorkspacePath(input.workspace, this.allowedWorkspaces);
    if (!workspaceCheck.allowed || !workspaceCheck.resolvedPath) {
      return { ok: false, error: workspaceCheck.reason ?? "Invalid workspace." };
    }

    const savedGoal = await readSavedGoal(workspaceCheck.resolvedPath);
    const ctx = await buildWorkspaceResumeContext(workspaceCheck.resolvedPath, input.instruction);
    const started = await this.startJob({
      prompt: ctx.prompt,
      workspace: workspaceCheck.resolvedPath,
      mode: input.mode ?? "plan",
      model: input.model,
      goal: savedGoal ?? undefined,
    });

    return {
      ...started,
      hasSavedState: ctx.hasSavedState,
      gitStatusSummary: ctx.gitStatusSummary,
    };
  }
}
