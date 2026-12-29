import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const staging = mkdtempSync(path.join(os.tmpdir(), "c-connect-mcpb-"));
const outFile = path.join(root, "C.connect.mcpb");

try {
  cpSync(path.join(root, "manifest.json"), path.join(staging, "manifest.json"));
  cpSync(path.join(root, "package.json"), path.join(staging, "package.json"));
  cpSync(path.join(root, "package-lock.json"), path.join(staging, "package-lock.json"));
  cpSync(path.join(root, "README.md"), path.join(staging, "README.md"));

  mkdirSync(path.join(staging, "dist"), { recursive: true });
  cpSync(path.join(root, "dist", "src"), path.join(staging, "dist", "src"), { recursive: true });

  execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts"], {
    cwd: staging,
    stdio: "inherit",
  });

  execFileSync("npx", ["--yes", "@anthropic-ai/mcpb", "pack", staging, outFile], {
    cwd: root,
    stdio: "inherit",
  });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
