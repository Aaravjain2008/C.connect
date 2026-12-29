import { realpath, stat } from "node:fs/promises";
import path from "node:path";

export interface WorkspaceValidationResult {
  allowed: boolean;
  resolvedPath: string | null;
  reason?: string;
}

/**
 * Parse allowed workspace roots from CLI argv (passed by `.mcpb` `${user_config.allowed_workspaces}`)
 * with fallback to `C_CONNECT_ALLOWED_WORKSPACES`. Ignores empty strings and unsubstituted `${...}` placeholders.
 */
export function resolveAllowedWorkspaces(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const fromArgv = argv
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("${"));
  if (fromArgv.length > 0) {
    return fromArgv;
  }
  return parseAllowedWorkspaces(env.C_CONNECT_ALLOWED_WORKSPACES);
}

/**
 * Parse allowed workspace roots from `C_CONNECT_ALLOWED_WORKSPACES`.
 * Accepts either a JSON array of strings or a platform-delimited (`:` / `;`) list.
 */
export function parseAllowedWorkspaces(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) {
    return [];
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("${")) {
    return [];
  }
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
      }
    } catch {
      // Fall through to delimiter splitting
    }
  }
  return trimmed
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Check whether `candidate` is equal to or strictly inside `root` after realpath resolution.
 */
function isPathInsideRoot(candidateReal: string, rootReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Validate that a requested workspace folder exists, is a directory,
 * and resolves (via fs.realpath, defeating symlinks) inside one of the allowed workspace roots.
 */
export async function validateWorkspacePath(
  requestedPath: string,
  allowedRoots: string[]
): Promise<WorkspaceValidationResult> {
  if (!requestedPath || !requestedPath.trim()) {
    return { allowed: false, resolvedPath: null, reason: "Workspace path is required." };
  }

  if (allowedRoots.length === 0) {
    return {
      allowed: false,
      resolvedPath: null,
      reason:
        "No allowed workspace folders are configured. Set allowed workspaces in C.connect extension settings (or C_CONNECT_ALLOWED_WORKSPACES).",
    };
  }

  let candidateReal: string;
  try {
    candidateReal = await realpath(path.resolve(requestedPath));
  } catch {
    return {
      allowed: false,
      resolvedPath: null,
      reason: `Workspace path does not exist or cannot be resolved: ${requestedPath}`,
    };
  }

  try {
    const info = await stat(candidateReal);
    if (!info.isDirectory()) {
      return {
        allowed: false,
        resolvedPath: null,
        reason: `Workspace path is not a directory: ${candidateReal}`,
      };
    }
  } catch {
    return {
      allowed: false,
      resolvedPath: null,
      reason: `Cannot stat workspace path: ${candidateReal}`,
    };
  }

  for (const root of allowedRoots) {
    try {
      const rootReal = await realpath(path.resolve(root));
      if (isPathInsideRoot(candidateReal, rootReal)) {
        return { allowed: true, resolvedPath: candidateReal };
      }
    } catch {
      // Skip non-existent configured root
    }
  }

  return {
    allowed: false,
    resolvedPath: null,
    reason: `Workspace path "${candidateReal}" is outside the allowed workspace folders.`,
  };
}
