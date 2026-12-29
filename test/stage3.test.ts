import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { JobManager } from "../src/jobs.js";
import { listAgyModels } from "../src/models.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c-connect-s3-"));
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

describe("Stage 3: status, cancel, continue, models, restart survival", () => {
  it("reports running status and then completed status", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      console.log(JSON.stringify({ event: "init", conversation_id: "conv-s3" }));
      console.log(JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: "conv-s3", step_type: "agent_response", state: "ACTIVE", text_delta: "Working..." }
      }));
      setTimeout(() => {
        console.log(JSON.stringify({
          event: "result",
          result: { conversation_id: "conv-s3", status: "SUCCESS", response: "All done." }
        }));
      }, 250);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({ prompt: "Do work", workspace });
    assert.equal(started.ok, true);

    const runningStatus = await mgr.getJobStatus(started.jobId!);
    assert.equal(runningStatus.ok, true);
    if (runningStatus.ok) {
      assert.equal(runningStatus.status, "running");
    }

    await mgr.waitForJob(started.jobId!);
    const doneStatus = await mgr.getJobStatus(started.jobId!);
    assert.equal(doneStatus.ok, true);
    if (doneStatus.ok) {
      assert.equal(doneStatus.status, "completed");
      assert.equal(doneStatus.conversationId, "conv-s3");
    }
  });

  it("cancels a running job and terminates its child process tree", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    const childPidFile = path.join(base, "child.pid");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({ prompt: "Long task", workspace });
    assert.equal(started.ok, true);

    // Wait briefly for child.pid to be written
    let childPid: number | null = null;
    for (let i = 0; i < 30; i++) {
      try {
        const fs = await import("node:fs/promises");
        const raw = await fs.readFile(childPidFile, "utf8");
        childPid = Number(raw.trim());
        if (childPid > 0) break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(childPid && childPid > 0, "Expected spawned grandchild PID");

    const cancelRes = await mgr.cancelJob(started.jobId!);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.status, "cancelled");

    await mgr.waitForJob(started.jobId!);
    await new Promise((r) => setTimeout(r, 150));

    let childAlive = true;
    try {
      process.kill(childPid!, 0);
    } catch {
      childAlive = false;
    }
    assert.equal(childAlive, false, "Grandchild process should be terminated on cancel");
  });

  it("continues a conversation with --conversation <id> and explicit --mode", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      const argv = process.argv.slice(2);
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-existing-99",
          status: "SUCCESS",
          response: "argv=" + JSON.stringify(argv)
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
      prompt: "Follow up",
      workspace,
      conversationId: "conv-existing-99",
      mode: "accept-edits",
    });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const res = await mgr.getJobResult(started.jobId!);
    assert.ok("jobId" in res);
    if ("jobId" in res) {
      assert.equal(res.status, "completed");
      assert.match(res.answer, /"--conversation","conv-existing-99"/);
      assert.match(res.answer, /"--mode","accept-edits"/);
    }
  });

  it("parses agy models output and strips spinner/ANSI codes", async () => {
    const base = await makeTempDir();
    const fakeAgy = await createFakeAgy(
      base,
      `
      process.stdout.write("\\r⠋ Fetching available models...\\r⠙ Fetching available models...\\r");
      process.stdout.write("gemini-helium-medium      Gemini Helium (Medium)\\n");
      process.stdout.write("gemini-4-hydrogen-medium  Gemini Hydrogen (Medium)\\n");
      `
    );

    const res = await listAgyModels({ configuredPath: fakeAgy, env: {} });
    assert.equal(res.ok, true);
    assert.equal(res.models.length, 2);
    assert.deepEqual(res.models[0], { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" });
    assert.deepEqual(res.models[1], { id: "gemini-4-hydrogen-medium", label: "Gemini Hydrogen (Medium)" });
  });

  it("survives server restart by reading job state from disk and reconciling stale PIDs", async () => {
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
        result: { conversation_id: "conv-disk", status: "SUCCESS", response: "Persisted answer" }
      }));
      `
    );

    const mgr1 = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });
    const started = await mgr1.startJob({ prompt: "Persist me", workspace });
    assert.equal(started.ok, true);
    await mgr1.waitForJob(started.jobId!);

    // Simulate a brand new server instance reading from the same stateDir
    const mgr2 = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });
    const statusAfterRestart = await mgr2.getJobStatus(started.jobId!);
    assert.equal(statusAfterRestart.ok, true);
    if (statusAfterRestart.ok) {
      assert.equal(statusAfterRestart.status, "completed");
      assert.equal(statusAfterRestart.conversationId, "conv-disk");
    }

    const resultAfterRestart = await mgr2.getJobResult(started.jobId!);
    assert.ok("jobId" in resultAfterRestart);
    if ("jobId" in resultAfterRestart) {
      assert.equal(resultAfterRestart.answer, "Persisted answer");
    }

    // Also test stale running job reconciliation
    const jobsDir = path.join(stateDir, "jobs");
    const staleId = "stale-job-1";
    await writeFile(
      path.join(jobsDir, `${staleId}.json`),
      JSON.stringify({
        jobId: staleId,
        conversationId: null,
        workspace,
        mode: "plan",
        model: null,
        promptSummary: "Stale",
        status: "running",
        pid: 999999,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        finishedAt: null,
        exitCode: null,
        answer: "",
        changedFiles: [],
        deniedActions: [],
        quotaMessage: null,
        usage: null,
        progressNote: "Running",
        error: null,
        logPath: path.join(jobsDir, `${staleId}.log`),
      }),
      "utf8"
    );

    const reconciled = await mgr2.getJobStatus(staleId);
    assert.equal(reconciled.ok, true);
    if (reconciled.ok) {
      assert.equal(reconciled.status, "failed");
    }
  });
});
