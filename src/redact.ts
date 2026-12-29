/**
 * Redact secrets, tokens, API keys, and passwords from text before logging or returning.
 */
export function redactSecrets(text: string): string {
  return text
    // Private key PEM blocks
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]"
    )
    // Authorization headers / Bearer tokens
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]")
    // Common Google / OpenAI / Anthropic / GitHub / AWS / Slack / npm key prefixes
    .replace(/\b(ya29\.[A-Za-z0-9_-]{10,})/g, "[REDACTED]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})/g, "[REDACTED]")
    .replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, "[REDACTED]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{20,})/g, "[REDACTED]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{10,})/g, "[REDACTED]")
    .replace(/\b(npm_[A-Za-z0-9]{20,})/g, "[REDACTED]")
    // Credentials inside URLs (scheme://user:pass@host)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    // Key=value or JSON-like password/secret/token/AWS fields (including quoted keys and short values)
    .replace(
      /((?:aws_?secret_?access_?key|secret_?access_?key|aws_?session_?token|password|passwd|secret|api_?key|access_?token|refresh_?token|auth_?token|private_?key)["']?\s*[:=]\s*["']?)([^\s"',}\]]+)(["']?)/gi,
      "$1[REDACTED]$3"
    );
}
