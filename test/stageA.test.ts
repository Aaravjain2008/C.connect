import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { redactSecrets } from "../src/redact.js";
import {
  computeWorkspaceDiff,
  isExcludedRelativePath,
  listWorkspaceFiles,
  MAX_SNAPSHOT_TEXT_BYTES,
  readWorkspaceFilePage,
  snapshotWorkspace,
} from "../src/supervisor.js";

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

describe("Stage A: Supervisor security, exclusions, snapshot & diff", () => {
  it("excludes .env, keys, certs, credentials, .git, .c-connect, and node_modules", async () => {
    const ws = await makeTempDir("cc-ws-");
    await mkdir(path.join(ws, ".git"), { recursive: true });
    await mkdir(path.join(ws, ".c-connect"), { recursive: true });
    await mkdir(path.join(ws, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(ws, "src"), { recursive: true });

    await writeFile(path.join(ws, ".env"), "API_KEY=12345\n");
    await writeFile(path.join(ws, ".env.production"), "SECRET=abc\n");
    await writeFile(path.join(ws, "server.key"), "key-data");
    await writeFile(path.join(ws, "cert.pem"), "pem-data");
    await writeFile(path.join(ws, "ca.crt"), "crt-data");
    await writeFile(path.join(ws, "id_ed25519"), "ssh-key");
    await writeFile(path.join(ws, ".npmrc"), "//registry/:_authToken=123");
    await writeFile(path.join(ws, "credentials.json"), "{}");
    await writeFile(path.join(ws, "app.secret.txt"), "shh");
    await writeFile(path.join(ws, "service-account-prod.json"), "{}");
    await writeFile(path.join(ws, ".git", "config"), "[core]\n");
    await writeFile(path.join(ws, ".c-connect", "PROGRESS.md"), "# Progress\n");
    await writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await writeFile(path.join(ws, "src", "app.ts"), "export const x = 1;\n");

    assert.equal(isExcludedRelativePath(".env"), true);
    assert.equal(isExcludedRelativePath(".git/config"), true);
    assert.equal(isExcludedRelativePath("src/app.ts"), false);

    const listed = await listWorkspaceFiles(ws, [ws]);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.files, ["src/app.ts"]);

    for (const excluded of [
      ".env",
      ".env.production",
      "server.key",
      "cert.pem",
      "ca.crt",
      "id_ed25519",
      ".npmrc",
      "credentials.json",
      "app.secret.txt",
      "service-account-prod.json",
      ".git/config",
      ".c-connect/PROGRESS.md",
      "node_modules/pkg/index.js",
    ]) {
      const readRes = await readWorkspaceFilePage(ws, excluded, [ws]);
      assert.equal(readRes.ok, false, `Expected ${excluded} to be rejected`);
      assert.match(readRes.error ?? "", /excluded/i);
    }
  });

  it("blocks path escapes and symlink escapes (both outside workspace and to excluded files)", async () => {
    const allowedRoot = await makeTempDir("cc-allowed-");
    const ws = path.join(allowedRoot, "project");
    await mkdir(ws, { recursive: true });
    const outsideDir = await makeTempDir("cc-outside-");
    const outsideFile = path.join(outsideDir, "outside.txt");
    await writeFile(outsideFile, "top secret outside\n");
    await writeFile(path.join(ws, ".env"), "DB_PASS=secret\n");
    await writeFile(path.join(ws, "ok.txt"), "hello\n");

    await symlink(outsideFile, path.join(ws, "escape-link.txt"));
    await symlink(path.join(ws, ".env"), path.join(ws, "env-link.txt"));

    const listed = await listWorkspaceFiles(ws, [allowedRoot]);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.files, ["ok.txt"]);

    const relEscape = await readWorkspaceFilePage(ws, "../outside.txt", [allowedRoot]);
    assert.equal(relEscape.ok, false);

    const absEscape = await readWorkspaceFilePage(ws, outsideFile, [allowedRoot]);
    assert.equal(absEscape.ok, false);

    const symEscape = await readWorkspaceFilePage(ws, "escape-link.txt", [allowedRoot]);
    assert.equal(symEscape.ok, false);
    assert.match(symEscape.error ?? "", /escape/i);

    const symEnv = await readWorkspaceFilePage(ws, "env-link.txt", [allowedRoot]);
    assert.equal(symEnv.ok, false);
    assert.match(symEnv.error ?? "", /excluded/i);
  });

  it("skips binary files and handles large files, pagination, and secret redaction", async () => {
    const ws = await makeTempDir("cc-types-");
    await writeFile(path.join(ws, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));

    const lines = Array.from({ length: 15 }, (_, i) =>
      i === 4
        ? `const token = "sk-ant-1234567890abcdef1234";`
        : i === 5
          ? `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----`
          : `line ${i + 1}`
    );
    await writeFile(path.join(ws, "notes.txt"), lines.join("\n"));

    const bigText = "a".repeat(MAX_SNAPSHOT_TEXT_BYTES + 1024);
    await writeFile(path.join(ws, "large.txt"), bigText);

    const binRead = await readWorkspaceFilePage(ws, "image.bin", [ws]);
    assert.equal(binRead.ok, false);
    assert.match(binRead.error ?? "", /binary/i);

    const page1 = await readWorkspaceFilePage(ws, "notes.txt", [ws], 1, 5);
    assert.equal(page1.ok, true);
    assert.equal(page1.hasMore, true);
    assert.match(page1.content ?? "", /UNTRUSTED_DATA_START/);
    assert.match(page1.content ?? "", /5: const token = "\[REDACTED\]";/);
    assert.doesNotMatch(page1.content ?? "", /sk-ant-1234567890abcdef1234/);

    const page2 = await readWorkspaceFilePage(ws, "notes.txt", [ws], 6, 5);
    assert.equal(page2.ok, true);
    assert.match(page2.content ?? "", /6: \[REDACTED_PRIVATE_KEY\]/);
    assert.doesNotMatch(page2.content ?? "", /MIIEowIBAAKCAQEA/);

    const snap = await snapshotWorkspace(ws, [ws]);
    assert.equal(snap.files["image.bin"].isBinary, true);
    assert.equal(snap.files["large.txt"].text, undefined);
    assert.ok(snap.skippedBinaryFiles.includes("image.bin"));
    assert.ok(snap.skippedLargeFiles.includes("large.txt"));
  });

  it("snapshots without git and computes added, modified, deleted, binary, and large diffs with redaction", async () => {
    const ws = await makeTempDir("cc-diff-");
    await mkdir(path.join(ws, "src"), { recursive: true });
    await writeFile(path.join(ws, "src", "main.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    await writeFile(path.join(ws, "old.txt"), "to be deleted\n");
    await writeFile(path.join(ws, "big.txt"), "x".repeat(MAX_SNAPSHOT_TEXT_BYTES + 100));
    await writeFile(path.join(ws, ".env"), "SECRET=initial\n");

    const before = await snapshotWorkspace(ws, [ws]);

    // Mutate workspace without git
    await writeFile(
      path.join(ws, "src", "main.ts"),
      "const a = 1;\nconst b = 20;\nconst c = 3;\nconst key = 'AIzaSyD1234567890123456789012345';\n"
    );
    await writeFile(path.join(ws, "src", "added.ts"), "export const added = true;\n");
    await writeFile(path.join(ws, "new.bin"), Buffer.from([0x00, 0x01, 0x02]));
    await writeFile(path.join(ws, "big.txt"), "y".repeat(MAX_SNAPSHOT_TEXT_BYTES + 200));
    await writeFile(path.join(ws, ".env"), "SECRET=changed\n");
    await rm(path.join(ws, "old.txt"));

    const after = await snapshotWorkspace(ws, [ws]);
    const diff = computeWorkspaceDiff(before, after);

    assert.deepEqual(diff.added, ["new.bin", "src/added.ts"]);
    assert.deepEqual(diff.modified, ["big.txt", "src/main.ts"]);
    assert.deepEqual(diff.deleted, ["old.txt"]);

    const mainItem = diff.items.find((i) => i.path === "src/main.ts");
    assert.ok(mainItem?.diff);
    assert.match(mainItem.diff, /-const b = 2;/);
    assert.match(mainItem.diff, /\+const b = 20;/);
    assert.match(mainItem.diff, /\[REDACTED\]/);
    assert.doesNotMatch(mainItem.diff, /AIzaSyD1234567890123456789012345/);

    const binItem = diff.items.find((i) => i.path === "new.bin");
    assert.match(binItem?.note ?? "", /Binary file/i);

    const bigItem = diff.items.find((i) => i.path === "big.txt");
    assert.match(bigItem?.note ?? "", /Large file/i);
  });

  it("excludes *.env, .envrc, *.tfstate, *.tfstate.*, local.properties, and .docker/config.json", async () => {
    const ws = await makeTempDir("cc-excl2-");
    await mkdir(path.join(ws, ".docker"), { recursive: true });
    await writeFile(path.join(ws, "prod.env"), "TOKEN=1\n");
    await writeFile(path.join(ws, ".envrc"), "export SECRET=1\n");
    await writeFile(path.join(ws, "terraform.tfstate"), "{}\n");
    await writeFile(path.join(ws, "terraform.tfstate.backup"), "{}\n");
    await writeFile(path.join(ws, "local.properties"), "sdk.dir=/tmp\n");
    await writeFile(path.join(ws, ".docker", "config.json"), "{}\n");
    await writeFile(path.join(ws, "keep.txt"), "ok\n");

    const listed = await listWorkspaceFiles(ws, [ws]);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.files, ["keep.txt"]);

    for (const rel of [
      "prod.env",
      ".envrc",
      "terraform.tfstate",
      "terraform.tfstate.backup",
      "local.properties",
      ".docker/config.json",
    ]) {
      assert.equal(isExcludedRelativePath(rel), true, `Expected ${rel} to be excluded`);
      const res = await readWorkspaceFilePage(ws, rel, [ws]);
      assert.equal(res.ok, false, `Expected ${rel} to be rejected`);
      assert.match(res.error ?? "", /excluded/i);
    }
  });

  it("redacts quoted JSON keys, URL credentials, and AWS_SECRET_ACCESS_KEY", () => {
    const sample = [
      '{"password": "x", "api_key": "y"}',
      "postgres://dbuser:s3cr3tPass@db.example.com:5432/app",
      "AWS_SECRET_ACCESS_KEY=x",
    ].join("\n");

    const redacted = redactSecrets(sample);
    assert.match(redacted, /"password": "\[REDACTED\]"/);
    assert.match(redacted, /"api_key": "\[REDACTED\]"/);
    assert.match(redacted, /postgres:\/\/\[REDACTED\]:\[REDACTED\]@db\.example\.com:5432\/app/);
    assert.doesNotMatch(redacted, /s3cr3tPass/);
    assert.match(redacted, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
  });
});
