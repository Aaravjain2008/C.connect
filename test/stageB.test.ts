import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { AUDIT_REQUIRED_INSTRUCTION, JobManager, MAX_FIX_ROUNDS } from "../src/jobs.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeMutatingFakeAgy(binDir: string): Promise<string> {
  const agyPath = path.join(binDir, "agy");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
let stdinData = "";
process.stdin.on("data", (c) => { stdinData += c.toString("utf8"); });
process.stdin.on("end", () => {
  const cwd = process.cwd();
  const args = process.argv.slice(2);
  const convIdx = args.indexOf("--conversation");
  const convId = convIdx !== -1 ? args[convIdx + 1] : "conv-sup-1";
  if (convIdx === -1) {
    fs.writeFileSync(path.join(cwd, "app.ts"), "export const v = 2;\\n");
    fs.writeFileSync(path.join(cwd, "added.ts"), "export const added = 1;\\n");
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=ignored\\n");
    if (fs.existsSync(path.join(cwd, "remove-me.txt"))) {
      fs.unlinkSync(path.join(cwd, "remove-me.txt"));
    }
  } else {
    fs.writeFileSync(path.join(cwd, "app.ts"), "export const v = 3;\\n");
  }
  console.log(JSON.stringify({ event: "init", conversation_id: convId }));
  console.log(JSON.stringify({ event: "result", status: "success", answer: "Done editing." }));
  process.exit(0);
});
`;
  await writeFile(agyPath, script, "utf8");
  await chmod(agyPath, 0o755);
  return agyPath;
}

describe("Stage B: JobManager change tracking & fix-round guardrails", () => {
  it("snapshots before and after a job without git, records diffs, and includes auditInstruction", async () => {
    const binDir = await makeTempDir("cc-bin-");
    const stateDir = await makeTempDir("cc-state-");
    const ws = await makeTempDir("cc-ws-");
    const agyPath = await makeMutatingFakeAgy(binDir);

    await writeFile(path.join(ws, "app.ts"), "export const v = 1;\n");
    await writeFile(path.join(ws, "remove-me.txt"), "bye\n");

    const jm = new JobManager({
      stateDir,
      configuredAgyPath: agyPath,
      allowedWorkspaces: [ws],
    });

    const started = await jm.startJob({
      prompt: "Update app.ts",
      workspace: ws,
      mode: "accept-edits",
      autoFix: true,
    });
    assert.equal(started.ok, true);
    await jm.waitForJob(started.jobId!);

    const res = await jm.getJobResult(started.jobId!);
    assert.equal(res.ok, true);
    if (!("status" in res)) return;
    assert.equal(res.autoFix, true);
    assert.equal(res.fixRound, 0);
    assert.equal(res.maxFixRounds, MAX_FIX_ROUNDS);
    assert.equal(res.auditInstruction, AUDIT_REQUIRED_INSTRUCTION);
    assert.ok(res.changedFiles.includes("app.ts"));
    assert.ok(res.changedFiles.includes("added.ts"));
    assert.ok(res.changedFiles.includes("remove-me.txt"));
    assert.equal(res.changedFiles.includes(".env"), false);

    const changes = await jm.getJobChanges(started.jobId!);
    assert.equal(changes.ok, true);
    assert.deepEqual(changes.diff?.added, ["added.ts"]);
    assert.deepEqual(changes.diff?.modified, ["app.ts"]);
    assert.deepEqual(changes.diff?.deleted, ["remove-me.txt"]);
    const appDiff = changes.diff?.items.find((i) => i.path === "app.ts");
    assert.match(appDiff?.diff ?? "", /-export const v = 1;/);
    assert.match(appDiff?.diff ?? "", /\+export const v = 2;/);
  });

  it("enforces at most 2 fix rounds per conversation", async () => {
    const binDir = await makeTempDir("cc-bin2-");
    const stateDir = await makeTempDir("cc-state2-");
    const ws = await makeTempDir("cc-ws2-");
    const agyPath = await makeMutatingFakeAgy(binDir);

    await writeFile(path.join(ws, "app.ts"), "export const v = 1;\n");

    const jm = new JobManager({
      stateDir,
      configuredAgyPath: agyPath,
      allowedWorkspaces: [ws],
    });

    const job0 = await jm.startJob({
      prompt: "Initial task",
      workspace: ws,
      mode: "accept-edits",
      autoFix: false,
    });
    assert.equal(job0.ok, true);
    await jm.waitForJob(job0.jobId!);

    const fix1 = await jm.startJob({
      prompt: "Fix round 1",
      workspace: ws,
      mode: "accept-edits",
      conversationId: "conv-sup-1",
      isFixRound: true,
    });
    assert.equal(fix1.ok, true);
    await jm.waitForJob(fix1.jobId!);
    const res1 = await jm.getJobResult(fix1.jobId!);
    assert.equal("fixRound" in res1 && res1.fixRound, 1);

    const fix2 = await jm.startJob({
      prompt: "Fix round 2",
      workspace: ws,
      mode: "accept-edits",
      conversationId: "conv-sup-1",
      isFixRound: true,
    });
    assert.equal(fix2.ok, true);
    await jm.waitForJob(fix2.jobId!);
    const res2 = await jm.getJobResult(fix2.jobId!);
    assert.equal("fixRound" in res2 && res2.fixRound, 2);

    const fix3 = await jm.startJob({
      prompt: "Fix round 3 should be blocked",
      workspace: ws,
      mode: "accept-edits",
      conversationId: "conv-sup-1",
      isFixRound: true,
    });
    assert.equal(fix3.ok, false);
    assert.match(fix3.error ?? "", /Maximum fix rounds \(2\) reached/i);
  });
});
