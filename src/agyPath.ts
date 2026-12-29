import { constants } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface FindAgyOptions {
  configuredPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface FindAgyResult {
  found: boolean;
  path: string | null;
  source: "configured" | "path" | "standard-location" | "not-found";
  error?: string;
}

async function isExecutableFile(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
    await access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function getBinaryNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
}

export function getStandardInstallLocations(
  platform: NodeJS.Platform,
  homeDir: string,
  env: NodeJS.ProcessEnv
): string[] {
  if (platform === "darwin") {
    return [
      path.join(homeDir, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      path.join(homeDir, ".antigravity", "bin", "agy"),
      "/Applications/Antigravity.app/Contents/Resources/bin/agy",
    ];
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return [
      path.join(localAppData, "Programs", "antigravity", "agy.exe"),
      path.join(localAppData, "antigravity", "bin", "agy.exe"),
      path.join(homeDir, ".local", "bin", "agy.exe"),
      path.join(homeDir, ".antigravity", "bin", "agy.exe"),
    ];
  }

  // Linux and other POSIX systems
  return [
    path.join(homeDir, ".local", "bin", "agy"),
    "/usr/local/bin/agy",
    "/usr/bin/agy",
    path.join(homeDir, ".antigravity", "bin", "agy"),
  ];
}

/**
 * Ignore empty strings or unsubstituted template placeholders like `${user_config.agy_path}`.
 */
export function sanitizeConfiguredAgyPath(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.startsWith("${")) {
    return undefined;
  }
  return trimmed;
}

/**
 * Locate the official `agy` CLI binary without invoking a shell.
 * Checks: (1) configured path / env var, (2) PATH, (3) standard OS install locations.
 */
export async function findAgyBinary(options: FindAgyOptions = {}): Promise<FindAgyResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const configured =
    sanitizeConfiguredAgyPath(options.configuredPath) ??
    sanitizeConfiguredAgyPath(env.C_CONNECT_AGY_PATH) ??
    sanitizeConfiguredAgyPath(env.AGY_PATH);

  if (configured) {
    const resolved = path.resolve(configured);
    if (await isExecutableFile(resolved, platform)) {
      return { found: true, path: resolved, source: "configured" };
    }
    return {
      found: false,
      path: null,
      source: "not-found",
      error: `Configured agy path is missing or not executable: ${resolved}`,
    };
  }

  const names = getBinaryNames(platform);
  const pathEnv = env.PATH ?? "";
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (await isExecutableFile(candidate, platform)) {
        return { found: true, path: candidate, source: "path" };
      }
    }
  }

  const standardLocations = getStandardInstallLocations(platform, homeDir, env);
  for (const candidate of standardLocations) {
    if (await isExecutableFile(candidate, platform)) {
      return { found: true, path: candidate, source: "standard-location" };
    }
  }

  return {
    found: false,
    path: null,
    source: "not-found",
    error: "Could not find the agy CLI in PATH or standard install locations.",
  };
}
