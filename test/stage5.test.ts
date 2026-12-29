import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { getMcpConfigForManifest, validateManifest } from "@anthropic-ai/mcpb";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { findAgyBinary, sanitizeConfiguredAgyPath } from "../src/agyPath.js";
import { JobManager } from "../src/jobs.js";
import { resolveAllowedWorkspaces } from "../src/security.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c-connect-s5-"));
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

describe("Stage 5: manifest, argv workspaces, agy_path, prompt logging, quota status, MCP SDK", () => {
  it("expands manifest.json via getMcpConfigForManifest with one folder, two folders, and blank agy_path", async () => {
    const manifestPath = path.resolve("manifest.json");
    const raw = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw);
    const validated = await validateManifest(manifestPath);
    assert.equal(validated, true);

    const extPath = "/tmp/c-connect-ext";
    const systemDirs = { home: os.homedir() };

    const oneFolder = await getMcpConfigForManifest({
      manifest,
      extensionPath: extPath,
      systemDirs,
      userConfig: {
        allowed_workspaces: ["/Users/test/proj1"],
        agy_path: "",
      },
      pathSeparator: path.sep,
    });
    assert.ok(oneFolder);
    assert.deepEqual(oneFolder.args, [`${extPath}/dist/src/index.js`, "/Users/test/proj1"]);
    assert.equal(oneFolder.env?.C_CONNECT_AGY_PATH, "");

    const twoFolders = await getMcpConfigForManifest({
      manifest,
      extensionPath: extPath,
      systemDirs,
      userConfig: {
        allowed_workspaces: ["/Users/test/proj1", "/Users/test/proj2"],
        agy_path: "",
      },
      pathSeparator: path.sep,
    });
    assert.ok(twoFolders);
    assert.deepEqual(twoFolders.args, [
      `${extPath}/dist/src/index.js`,
      "/Users/test/proj1",
      "/Users/test/proj2",
    ]);
    assert.equal(twoFolders.env?.C_CONNECT_AGY_PATH, "");
  });

  it("reads allowed workspaces from process.argv and ignores unsubstituted placeholders", () => {
    assert.deepEqual(
      resolveAllowedWorkspaces(["/ws/a", "/ws/b", "${user_config.allowed_workspaces}"], {}),
      ["/ws/a", "/ws/b"]
    );
    assert.deepEqual(
      resolveAllowedWorkspaces(["${user_config.allowed_workspaces}"], {
        C_CONNECT_ALLOWED_WORKSPACES: "/ws/fallback",
      }),
      ["/ws/fallback"]
    );
  });

  it("ignores blank or unsubstituted '${...}' agy_path values and falls back to PATH", async () => {
    assert.equal(sanitizeConfiguredAgyPath(""), undefined);
    assert.equal(sanitizeConfiguredAgyPath("   "), undefined);
    assert.equal(sanitizeConfiguredAgyPath("${user_config.agy_path}"), undefined);

    const dir = await makeTempDir();
    const fakeAgy = await createFakeAgy(dir, `console.log("1.6.2");`);
    const found = await findAgyBinary({
      configuredPath: "${user_config.agy_path}",
      env: { PATH: dir, C_CONNECT_AGY_PATH: "${user_config.agy_path}" },
      platform: "darwin",
      homeDir: dir,
    });
    assert.equal(found.found, true);
    assert.equal(found.path, fakeAgy);
    assert.equal(found.source, "path");
  });

  it("saves full redacted prompt in .c-connect/CONTEXT_LOG.md and preserves original goal on resume", async () => {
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
        result: { conversation_id: "conv-goal", status: "SUCCESS", response: "Step complete." }
      }));
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const longPrompt =
      "Build a minimal accessible to-do app with keyboard shortcuts, local persistence, " +
      "and token redaction for Bearer super_secret_token_abc123. " +
      "TAIL_MARKER_END_OF_LONG_PROMPT_" +
      "X".repeat(160);

    const first = await mgr.startJob({ prompt: longPrompt, workspace });
    assert.equal(first.ok, true);
    await mgr.waitForJob(first.jobId!);

    const contextLog = await readFile(path.join(workspace, ".c-connect", "CONTEXT_LOG.md"), "utf8");
    assert.ok(contextLog.includes("TAIL_MARKER_END_OF_LONG_PROMPT_"), "Full prompt must be saved in CONTEXT_LOG.md");
    assert.ok(!contextLog.includes("super_secret_token_abc123"));
    assert.match(contextLog, /\[REDACTED\]/);

    const resumed = await mgr.resumeWorkspace({ workspace, instruction: "Finish tests" });
    assert.equal(resumed.ok, true);
    await mgr.waitForJob(resumed.jobId!);

    const progressAfterResume = await readFile(path.join(workspace, ".c-connect", "PROGRESS.md"), "utf8");
    assert.match(progressAfterResume, /Build a minimal accessible to-do app/);
    assert.ok(!progressAfterResume.includes("Resume work in this workspace"));
  });

  it("only reports quota_exceeded when a run actually fails with a quota/rate-limit error", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    const stateDir = path.join(base, "state");
    await mkdir(workspace, { recursive: true });

    const fakeAgy = await createFakeAgy(
      base,
      `
      const fs = require("node:fs");
      fs.readFileSync(0, "utf8");
      console.error("Info: checking quota usage before running.");
      console.log(JSON.stringify({
        event: "result",
        result: { conversation_id: "conv-ok", status: "SUCCESS", response: "Succeeded cleanly." }
      }));
      process.exit(0);
      `
    );

    const mgr = new JobManager({
      stateDir,
      configuredAgyPath: fakeAgy,
      allowedWorkspaces: [workspace],
    });

    const started = await mgr.startJob({ prompt: "Check", workspace });
    assert.equal(started.ok, true);
    await mgr.waitForJob(started.jobId!);

    const res = await mgr.getJobResult(started.jobId!);
    assert.ok("jobId" in res);
    if ("jobId" in res) {
      assert.equal(res.status, "completed");
      assert.equal(res.ok, true);
      assert.equal(res.quotaMessage, null);
    }
  });

  it("exposes agy_health and agy_models without agy_path input and works over MCP SDK stdio with argv workspaces", async () => {
    const base = await makeTempDir();
    const workspace = path.join(base, "ws");
    await mkdir(workspace, { recursive: true });

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["dist/src/index.js", workspace],
      env: {
        ...process.env,
        C_CONNECT_AGY_PATH: "${user_config.agy_path}",
      },
    });

    const client = new Client({ name: "stage5-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const healthTool = listed.tools.find((t) => t.name === "agy_health");
      const modelsTool = listed.tools.find((t) => t.name === "agy_models");
      assert.ok(healthTool);
      assert.ok(modelsTool);
      assert.equal("agy_path" in (healthTool.inputSchema.properties ?? {}), false);
      assert.equal("agy_path" in (modelsTool.inputSchema.properties ?? {}), false);

      const healthRes = await client.callTool({ name: "agy_health", arguments: {} });
      const text = (healthRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
      assert.match(text, /Found: yes/);
    } finally {
      await client.close();
    }
  });
});
