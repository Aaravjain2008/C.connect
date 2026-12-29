import { findAgyBinary, type FindAgyOptions } from "./agyPath.js";
import { runBinary, type CommandRunner } from "./exec.js";

export interface AgyHealthReport {
  ok: boolean;
  found: boolean;
  path: string | null;
  source: "configured" | "path" | "standard-location" | "not-found";
  version: string | null;
  signedIn: boolean;
  statusMessage: string;
  hint?: string;
}

export interface HealthCheckOptions extends FindAgyOptions {
  runner?: CommandRunner;
  timeoutMs?: number;
}

function getInstallHint(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "Install the Antigravity CLI (agy) with PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`, then run `agy` to sign in.";
  }
  return "Install the Antigravity CLI (agy) with: `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` to sign in.";
}

/**
 * Redact anything that looks like an OAuth/bearer/API token if ever printed by CLI diagnostics.
 */
export function redactSensitiveText(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(ya29\.[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]");
}

/**
 * Check whether `agy` is installed, its version, and whether the user is signed in.
 */
export async function checkAgyHealth(options: HealthCheckOptions = {}): Promise<AgyHealthReport> {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? runBinary;
  const timeoutMs = options.timeoutMs ?? 8_000;

  const located = await findAgyBinary(options);
  if (!located.found || !located.path) {
    return {
      ok: false,
      found: false,
      path: null,
      source: located.source,
      version: null,
      signedIn: false,
      statusMessage: located.error ?? "agy CLI was not found.",
      hint: getInstallHint(platform),
    };
  }

  const versionResult = await runner(located.path, ["--version"], {
    env: options.env,
    timeoutMs,
  });

  if (versionResult.error || versionResult.timedOut || versionResult.exitCode !== 0) {
    const detail = versionResult.error
      ? versionResult.error
      : versionResult.timedOut
        ? "Timed out running `agy --version`."
        : redactSensitiveText(versionResult.stderr.trim() || `Exited with code ${versionResult.exitCode}`);
    return {
      ok: false,
      found: true,
      path: located.path,
      source: located.source,
      version: null,
      signedIn: false,
      statusMessage: `Found agy at ${located.path}, but failed to read version: ${detail}`,
    };
  }

  const versionLine = versionResult.stdout.trim().split(/\r?\n/)[0]?.trim() || null;

  const authResult = await runner(located.path, ["login", "--status"], {
    env: options.env,
    timeoutMs,
  });

  if (authResult.error || authResult.timedOut) {
    const detail = authResult.error ?? "Timed out checking `agy login --status`.";
    return {
      ok: false,
      found: true,
      path: located.path,
      source: located.source,
      version: versionLine,
      signedIn: false,
      statusMessage: `Found agy ${versionLine ?? ""} at ${located.path}, but auth check failed: ${detail}`.trim(),
    };
  }

  const signedIn = authResult.exitCode === 0;
  const rawAuthText = (authResult.stdout.trim() || authResult.stderr.trim() || "").split(/\r?\n/)[0] ?? "";
  const safeAuthText = redactSensitiveText(rawAuthText);

  if (!signedIn) {
    return {
      ok: false,
      found: true,
      path: located.path,
      source: located.source,
      version: versionLine,
      signedIn: false,
      statusMessage: safeAuthText || "agy is installed but not signed in.",
      hint: "Run `agy login` in your terminal to sign in with your Google account.",
    };
  }

  return {
    ok: true,
    found: true,
    path: located.path,
    source: located.source,
    version: versionLine,
    signedIn: true,
    statusMessage: safeAuthText || "Signed in.",
  };
}
