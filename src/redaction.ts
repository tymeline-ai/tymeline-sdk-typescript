/**
 * Secret redaction for captured memory content.
 *
 * Capture filters run before anything leaves the process: secret-shaped
 * strings are replaced with {@link REDACTED} before a write is sent and
 * before it is spooled to disk, so credentials never reach the vault or
 * the offline spool. The pattern set mirrors the Python SDK.
 */

export const REDACTED = "[REDACTED: secret-shaped content not captured]";

export const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----/gs,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, // Anthropic keys (before generic sk-)
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style keys
  /\btym_[A-Za-z0-9_-]{16,}\b/g, // Tymeline keys
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub classic tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, // GitHub fine-grained tokens
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g, // GitLab tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API keys
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, // JWTs
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key)\s*[:=]\s*\S+/gi,
];

/** Replace every secret-shaped substring in `text` with {@link REDACTED}. */
export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result;
}
