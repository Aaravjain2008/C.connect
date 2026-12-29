import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { JobManager } from "../src/jobs.js";
import { ensureCConnectGitignore, extractQuotaResetTime } from "../src/workspaceState.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c-connect-s4-"));
  tempDirs.push(dir);
  return dir;
}

async function createFakeAgy(dir: string, scriptBody: string): Promise<string> {
  const filePath = path.join(dir, "agy");
  await writeFile(filePath, `#!${process.execPath}\n${scriptBody}`, "utf8");
  await chmod(filePath, 0o755);
  return filePath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Stage 4: project resume, .c-connect logs, gitignore, quota limits", () => {
  it("adds .c-connect/ to .gitignore without duplicating", async () => {
    const base = await makeTempDir();
    await writeFile(path.join(base, ".gitignore"), "node_modules/\n", "utf8");

    await ensureCConnectGitignore(base);
    await ensureCConnectGitignore(base);

    const content = await readFile(path.join(base, ".gitignore"), "utf8");
    const matches = content.match(/\.c-connect\//g) ?? [];
    assert.equal(matches.length, 1);
  });

  it("writes .c-connect/PROGRESS.md, CONTEXT_LOG.md, and jobs.log with secret redaction", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-ws-1",
          status: "SUCCESS",
          response: "Done with Bearer secret_token_xyz"
        }
      }));
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({
      prompt: "Use api_key=my_secret_12345 to inspect",
      workspace,
    });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const progress = await readFile(path.join(workspace, ".c-connect", "PROGRESS.md"), "utf8");
    const contextLog = await readFile(path.join(workspace, ".c-connect", "CONTEXT_LOG.md"), "utf8");
    const jobsLog = await readFile(path.join(workspace, ".c-connect", "jobs.log"), "utf8");
    const gitignore = await readFile(path.join(workspace, ".gitignore"), "utf8");

    assert.match(gitignore, /\.c-connect\//);
    assert.match(progress, /completed/);
    assert.ok(!progress.includes("my_secret_12345"));
    assert.ok(!progress.includes("secret_token_xyz"));
    assert.match(contextLog, /\[REDACTED\]/);
    assert.match(jobsLog, /START job=/);
    assert.match(jobsLog, /END job=/);
  });

  it("saves state and stops without retrying when quota limit is hit", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    const counterFile = path.join(base, "runs.txt");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
      console.error("Quota limit reached. Resets at 2026-12-22 21:00 UTC.");
      process.exit(1);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({ prompt: "Plan feature", workspace });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const res = await mgr.getJobResult(started.jobId!);
    assert.ok("jobId" in res);
    if ("jobId" in res) {
      assert.equal(res.status, "quota_exceeded");
      assert.match(res.quotaMessage ?? "", /Quota limit reached/);
      assert.equal(res.quotaResetTime, "2026-12-22 21:00 UTC");
    }

    const runs = (await readFile(counterFile, "utf8")).trim().split("\n");
    assert.equal(runs.length, 1, "Must not retry in a loop on quota limit");

    assert.equal(extractQuotaResetTime("Rate limit; try again in 15 minutes."), "15 minutes");
  });

  it("agy_resume starts a new conversation from .c-connect/ files and git status alone", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    execFileSync("git", ["init"], { cwd: workspace });
    await writeFile(path.join(workspace, "todo.txt"), "unfinished item\n", "utf8");

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      const input = JSON.parse(fs.readFileSync(0, "utf8").trim());
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-resumed-1",
          status: "SUCCESS",
          response: "RESUMED_PROMPT=" + input.message.content
        }
      }));
      `
    );

    // Seed workspace state as if a previous session stopped
    const mgr1 = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });
    const prev = await mgr1.startJob({ prompt: "Build to-do app step 1", workspace });
    await mgr1.waitForJob(prev.jobId!);

    // Brand new JobManager (simulating new conversation / restarted app)
    const mgr2 = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });
    const resumed = await mgr2.resumeWorkspace({
      workspace,
      instruction: "Continue with step 2",
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.hasSavedState, true);
    await mgr2.waitForJob(resumed.jobId!);

    const res = await mgr2.getJobResult(resumed.jobId!);
    assert.ok("jobId" in res);
    if ("jobId" in res) {
      assert.equal(res.status, "completed");
      assert.match(res.answer, /Saved PROGRESS\.md/);
      assert.match(res.answer, /Build to-do app step 1/);
      assert.match(res.answer, /Git Status/);
      assert.match(res.answer, /todo\.txt/);
      assert.match(res.answer, /Continue with step 2/);
    }
  });
});
