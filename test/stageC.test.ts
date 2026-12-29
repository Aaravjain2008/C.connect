import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AUDIT_REQUIRED_INSTRUCTION } from "../src/jobs.js";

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

describe("Stage C: Supervisor MCP tools, server instructions, and stdio e2e", () => {
  it("exposes agy_changes, agy_list_files, agy_read_file, server instructions, and audit footer over stdio", async () => {
    const binDir = await makeTempDir("cc-c-bin-");
    const ws = await makeTempDir("cc-c-ws-");
    const outside = await makeTempDir("cc-c-out-");
    const outsideFile = path.join(outside, "secret.txt");
    await writeFile(outsideFile, "outside\n");

    const agyPath = path.join(binDir, "agy");
    await writeFile(
      agyPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
process.stdin.resume();
process.stdin.on("end", () => {
  fs.writeFileSync(path.join(process.cwd(), "hello.ts"), "export const x = 42;\\n");
  console.log(JSON.stringify({ event: "init", conversation_id: "conv-c-1" }));
  console.log(JSON.stringify({ event: "result", status: "success", answer: "Created hello.ts." }));
  process.exit(0);
});
`,
      "utf8"
    );
    await chmod(agyPath, 0o755);

    await mkdir(path.join(ws, ".git"), { recursive: true });
    await writeFile(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main\n");
    await writeFile(path.join(ws, ".env"), "API_KEY=hidden\n");
    await writeFile(path.join(ws, "readme.txt"), "line1\nline2\nline3\nline4\n");
    await symlink(outsideFile, path.join(ws, "bad-link.txt"));

    const client = new Client({ name: "stageC-test", version: "0.1.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/src/index.js"), ws],
      env: {
        ...process.env,
        C_CONNECT_AGY_PATH: agyPath,
      },
    });

    await client.connect(transport);
    try {
      const instructions = client.getInstructions() ?? "";
      assert.ok(instructions.includes(AUDIT_REQUIRED_INSTRUCTION));

      const toolsList = await client.listTools();
      const toolMap = new Map(toolsList.tools.map((t) => [t.name, t]));
      for (const name of ["agy_changes", "agy_list_files", "agy_read_file"]) {
        assert.ok(toolMap.has(name), `Missing tool ${name}`);
      }
      for (const name of ["agy_start", "agy_result", "agy_continue", "agy_changes"]) {
        assert.ok(
          (toolMap.get(name)?.description ?? "").includes(AUDIT_REQUIRED_INSTRUCTION),
          `Expected audit instruction in ${name} description`
        );
      }

      // agy_list_files
      const listed = await client.callTool({ name: "agy_list_files", arguments: { workspace: ws } });
      const listedText = (listed.content as Array<{ text: string }>)[0].text;
      assert.match(listedText, /readme\.txt/);
      assert.doesNotMatch(listedText, /\.env/);
      assert.doesNotMatch(listedText, /bad-link\.txt/);

      // agy_read_file pagination
      const page = await client.callTool({
        name: "agy_read_file",
        arguments: { workspace: ws, path: "readme.txt", offset: 2, limit: 2 },
      });
      const pageText = (page.content as Array<{ text: string }>)[0].text;
      assert.match(pageText, /2: line2/);
      assert.match(pageText, /3: line3/);
      assert.match(pageText, /hasMore: yes/);

      // agy_read_file rejects excluded & symlink escape
      const envRead = await client.callTool({
        name: "agy_read_file",
        arguments: { workspace: ws, path: ".env" },
      });
      assert.equal(envRead.isError, true);

      const symRead = await client.callTool({
        name: "agy_read_file",
        arguments: { workspace: ws, path: "bad-link.txt" },
      });
      assert.equal(symRead.isError, true);

      // agy_start -> agy_result -> agy_changes
      const started = await client.callTool({
        name: "agy_start",
        arguments: { prompt: "Create hello.ts", workspace: ws, mode: "accept-edits" },
      });
      const startText = (started.content as Array<{ text: string }>)[0].text;
      const jobIdMatch = startText.match(/Job ID:\s*(\S+)/);
      assert.ok(jobIdMatch);
      const jobId = jobIdMatch[1];

      // Poll briefly for fake agy to finish
      let statusText = "";
      for (let i = 0; i < 20; i++) {
        const st = await client.callTool({ name: "agy_status", arguments: { job_id: jobId } });
        statusText = (st.content as Array<{ text: string }>)[0].text;
        if (!/Status:\s*running/.test(statusText)) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      const resultRes = await client.callTool({ name: "agy_result", arguments: { job_id: jobId } });
      const resultText = (resultRes.content as Array<{ text: string }>)[0].text;
      assert.ok(resultText.endsWith(AUDIT_REQUIRED_INSTRUCTION));

      const changesRes = await client.callTool({ name: "agy_changes", arguments: { job_id: jobId } });
      const changesText = (changesRes.content as Array<{ text: string }>)[0].text;
      assert.match(changesText, /Added \(1\): hello\.ts/);
      assert.match(changesText, /\+export const x = 42;/);
      assert.match(changesText, /UNTRUSTED_DATA_START/);
    } finally {
      await client.close();
    }
  });
});
