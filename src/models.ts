import { findAgyBinary, type FindAgyOptions } from "./agyPath.js";
import { runBinary, type CommandRunner } from "./exec.js";
import { redactSecrets } from "./redact.js";

export interface AgyModelInfo {
  id: string;
  label: string;
}

export interface ListModelsResult {
  ok: boolean;
  models: AgyModelInfo[];
  rawText: string;
  error?: string;
}

export interface ListModelsOptions extends FindAgyOptions {
  runner?: CommandRunner;
  timeoutMs?: number;
}

function stripAnsiAndSpinners(raw: string): string {
  // Remove ANSI escape sequences and carriage-return spinner lines
  const withoutAnsi = raw.replace(/\x1B\[[0-9;?]*[A-Za-z]/g, "");
  const lines = withoutAnsi.split(/\n/);
  const cleaned: string[] = [];
  for (const line of lines) {
    // If carriage returns were used for spinner frames, keep only the final segment after `\r`
    const parts = line.split("\r");
    const last = parts[parts.length - 1]?.trim() ?? "";
    if (!last || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*Fetching available models/i.test(last)) {
      continue;
    }
    cleaned.push(last);
  }
  return cleaned.join("\n");
}

/**
 * List available models by running `agy models`.
 */
export async function listAgyModels(options: ListModelsOptions = {}): Promise<ListModelsResult> {
  const runner = options.runner ?? runBinary;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const located = await findAgyBinary(options);
  if (!located.found || !located.path) {
    return {
      ok: false,
      models: [],
      rawText: "",
      error: located.error ?? "agy CLI was not found.",
    };
  }

  const res = await runner(located.path, ["models"], {
    env: options.env,
    timeoutMs,
  });

  if (res.error || res.timedOut || res.exitCode !== 0) {
    const detail = res.error
      ? res.error
      : res.timedOut
        ? "Timed out running `agy models`."
        : redactSecrets(res.stderr.trim() || `agy models exited with code ${res.exitCode}`);
    return {
      ok: false,
      models: [],
      rawText: "",
      error: detail,
    };
  }

  const cleaned = redactSecrets(stripAnsiAndSpinners(res.stdout));
  const models: AgyModelInfo[] = [];

  for (const line of cleaned.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-zA-Z0-9._-]+)\s+(.+)$/);
    if (match) {
      models.push({ id: match[1], label: match[2].trim() });
    }
  }

  return {
    ok: true,
    models,
    rawText: cleaned,
  };
}
