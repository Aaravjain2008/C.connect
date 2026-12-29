import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildAgyArgs, JobManager } from "../src/jobs.js";
import { redactSecrets } from "../src/redact.js";
import { parseAllowedWorkspaces, validateWorkspacePath } from "../src/security.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c-connect-s2-"));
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

describe("Stage 2: workspace security", () => {
  it("parses JSON array and delimiter-separated allowed workspaces", () => {
    assert.deepEqual(parseAllowedWorkspaces('["/a","/b"]'), ["/a", "/b"]);
    assert.deepEqual(parseAllowedWorkspaces(`/a${path.delimiter}/b`), ["/a", "/b"]);
    assert.deepEqual(parseAllowedWorkspaces(""), []);
  });

  it("rejects when no allowed workspaces are configured", async () => {
    const dir = await makeTempDir();
    const res = await validateWorkspacePath(dir, []);
    assert.equal(res.allowed, false);
    assert.match(res.reason ?? "", /No allowed workspace/i);
  });

  it("rejects paths outside allowed roots and symlink escapes", async () => {
    const base = await makeTempDir();
    const allowedRoot = path.join(base, "allowed");
    const outsideDir = path.join(base, "outside");
    const nestedDir = path.join(allowedRoot, "project");
    const symlinkEscape = path.join(allowedRoot, "escape-link");

    await mkdir(nestedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, symlinkEscape);

    const okNested = await validateWorkspacePath(nestedDir, [allowedRoot]);
    assert.equal(okNested.allowed, true);

    const badOutside = await validateWorkspacePath(outsideDir, [allowedRoot]);
    assert.equal(badOutside.allowed, false);
    assert.match(badOutside.reason ?? "", /outside/i);

    const badSymlink = await validateWorkspacePath(symlinkEscape, [allowedRoot]);
    assert.equal(badSymlink.allowed, false);
    assert.match(badSymlink.reason ?? "", /outside/i);
  });
});

describe("Stage 2: agy_start, agy_result, flags, denials, redaction", () => {
  it("always passes --mode explicitly (defaulting to plan) and never --dangerously-skip-permissions", () => {
    const planArgs = buildAgyArgs({ mode: "plan", maxRuntimeSeconds: 600, sandbox: true });
    assert.equal(planArgs[0], "--mode");
    assert.equal(planArgs[1], "plan");
    assert.ok(planArgs.includes("--sandbox"));
    assert.ok(!planArgs.includes("--dangerously-skip-permissions"));

    const editArgs = buildAgyArgs({ mode: "accept-edits", model: "gemini-helium-low", maxRuntimeSeconds: 60, sandbox: true });
    assert.equal(editArgs[0], "--mode");
    assert.equal(editArgs[1], "accept-edits");
    assert.ok(editArgs.includes("--model"));
    assert.ok(editArgs.includes("gemini-helium-low"));
    assert.ok(!editArgs.includes("--dangerously-skip-permissions"));
  });

  it("passes prompts starting with '-' via stdin NDJSON and not in argv", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      const argv = process.argv.slice(2);
      const stdinData = fs.readFileSync(0, "utf8").trim();
      const parsed = JSON.parse(stdinData);
      console.log(JSON.stringify({ event: "init", conversation_id: "conv-123" }));
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-123",
          status: "SUCCESS",
          response: "argv=" + JSON.stringify(argv) + " prompt=" + parsed.message.content,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 }
        }
      }));
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const dangerousPrompt = "--dangerously-skip-permissions -p hello";
    const started = await mgr.startJob({ prompt: dangerousPrompt, workspace });
    assert.equal(started.ok, true);
    assert.equal(started.mode, "plan");
    assert.ok(started.jobId);

    await mgr.waitForJob(started.jobId!);
    const result = await mgr.getJobResult(started.jobId!);
    assert.equal("jobId" in result && result.status, "completed");
    if ("jobId" in result) {
      assert.equal(result.ok, true);
      assert.equal(result.conversationId, "conv-123");
      assert.match(result.answer, /"--mode","plan"/);
      assert.ok(!result.answer.includes('"--dangerously-skip-permissions"'));
      assert.ok(result.answer.includes(`prompt=${dangerousPrompt}`));
      assert.equal(result.usage?.total_tokens, 15);
    }
  });

  it("never reports a clean success when stderr reports a denied action even on exit 0", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      console.error("Permission denied: run_command requires approval in headless mode");
      console.log(JSON.stringify({ event: "init", conversation_id: "conv-denial" }));
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-denial",
          status: "SUCCESS",
          response: "Partial answer despite denial."
        }
      }));
      process.exit(0);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({ prompt: "Run tests", workspace, mode: "accept-edits" });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const result = await mgr.getJobResult(started.jobId!);
    assert.ok("jobId" in result);
    if ("jobId" in result) {
      assert.equal(result.ok, false);
      assert.equal(result.status, "completed_with_denials");
      assert.equal(result.exitCode, 0);
      assert.equal(result.deniedActions.length, 1);
      assert.match(result.deniedActions[0], /Permission denied/);
    }
  });

  it("caps returned answer, saves full redacted log, and redacts secrets", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const longBody = "A".repeat(300) + " Bearer top_secret_token_12345 " + "ya29.a0AfH6SM_very_secret_oauth";
    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      console.log(JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-cap",
          status: "SUCCESS",
          response: ${JSON.stringify(longBody)}
        }
      }));
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
      resultCapChars: 120,
    });

    const started = await mgr.startJob({ prompt: "Summarize", workspace });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const result = await mgr.getJobResult(started.jobId!);
    assert.ok("jobId" in result);
    if ("jobId" in result) {
      assert.equal(result.truncated, true);
      assert.match(result.answer, /Output truncated/);
      const logContent = await readFile(result.logPath, "utf8");
      assert.ok(!logContent.includes("top_secret_token_12345"));
      assert.ok(!logContent.includes("ya29.a0AfH6SM_very_secret_oauth"));
      assert.match(logContent, /\[REDACTED\]/);
    }

    assert.equal(
      redactSecrets("api_key=my_super_secret_key"),
      "api_key=[REDACTED]"
    );
  });

  it("enforces maxConcurrentJobs limit", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      setTimeout(() => {
        console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "done" } }));
      }, 400);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
      maxConcurrentJobs: 1,
    });

    const first = await mgr.startJob({ prompt: "First", workspace });
    assert.equal(first.ok, true);

    const second = await mgr.startJob({ prompt: "Second", workspace });
    assert.equal(second.ok, false);
    assert.match(second.error ?? "", /Maximum concurrent jobs/i);

    await mgr.waitForJob(first.jobId!);
  });
});
