import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { findAgyBinary } from "../src/agyPath.js";
import { checkAgyHealth, redactSensitiveText } from "../src/health.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "c-connect-test-"));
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

describe("Stage 1: agy discovery and agy_health", () => {
  it("reports found, version, and signedIn=true for a healthy fake agy via configuredPath", async () => {
    const dir = await makeTempDir();
    const fakeAgy = await createFakeAgy(
      dir,
      `
      const args = process.argv.slice(2);
      if (args[0] === "--version") {
        console.log("1.6.2");
        process.exit(0);
      }
      if (args[0] === "login" && args[1] === "--status") {
        console.log("Signed in as test@example.com (Google OAuth).");
        process.exit(0);
      }
      process.exit(2);
      `
    );

    const report = await checkAgyHealth({
      configuredPath: fakeAgy,
      env: {},
    });

    assert.equal(report.ok, true);
    assert.equal(report.found, true);
    assert.equal(report.path, fakeAgy);
    assert.equal(report.source, "configured");
    assert.equal(report.version, "1.6.2");
    assert.equal(report.signedIn, true);
    assert.match(report.statusMessage, /Signed in/);
  });

  it("finds agy on PATH when configuredPath is not provided", async () => {
    const dir = await makeTempDir();
    const fakeAgy = await createFakeAgy(
      dir,
      `
      const args = process.argv.slice(2);
      if (args[0] === "--version") { console.log("1.6.2"); process.exit(0); }
      if (args[0] === "login" && args[1] === "--status") { console.log("Signed in."); process.exit(0); }
      process.exit(2);
      `
    );

    const found = await findAgyBinary({
      env: { PATH: dir },
      platform: "darwin",
      homeDir: dir,
    });
    assert.equal(found.found, true);
    assert.equal(found.path, fakeAgy);
    assert.equal(found.source, "path");

    const report = await checkAgyHealth({
      env: { PATH: dir },
      platform: "darwin",
      homeDir: dir,
    });
    assert.equal(report.ok, true);
    assert.equal(report.source, "path");
    assert.equal(report.version, "1.6.2");
  });

  it("reports found=true and signedIn=false when agy login --status exits 1", async () => {
    const dir = await makeTempDir();
    const fakeAgy = await createFakeAgy(
      dir,
      `
      const args = process.argv.slice(2);
      if (args[0] === "--version") { console.log("1.6.2"); process.exit(0); }
      if (args[0] === "login" && args[1] === "--status") {
        console.error("Not signed in.");
        process.exit(1);
      }
      process.exit(2);
      `
    );

    const report = await checkAgyHealth({
      configuredPath: fakeAgy,
      env: {},
    });

    assert.equal(report.ok, false);
    assert.equal(report.found, true);
    assert.equal(report.version, "1.6.2");
    assert.equal(report.signedIn, false);
    assert.match(report.hint ?? "", /agy login/);
  });

  it("reports found=false when agy is missing from PATH and standard locations", async () => {
    const emptyDir = await makeTempDir();
    const report = await checkAgyHealth({
      env: { PATH: emptyDir },
      platform: "linux",
      homeDir: emptyDir,
    });

    assert.equal(report.ok, false);
    assert.equal(report.found, false);
    assert.equal(report.path, null);
    assert.equal(report.version, null);
    assert.equal(report.signedIn, false);
    assert.match(report.hint ?? "", /install\.sh/);
  });

  it("reports found=false when configuredPath does not exist", async () => {
    const emptyDir = await makeTempDir();
    const missingPath = path.join(emptyDir, "does-not-exist");

    const report = await checkAgyHealth({
      configuredPath: missingPath,
      env: {},
    });

    assert.equal(report.ok, false);
    assert.equal(report.found, false);
    assert.match(report.statusMessage, /missing or not executable/i);
  });

  it("redacts bearer and OAuth tokens in status output", () => {
    const raw = "Error: Bearer secret_abc_123 and ya29.a0AfH6SM_token";
    const safe = redactSensitiveText(raw);
    assert.equal(safe, "Error: Bearer [REDACTED] and [REDACTED]");
  });
});
