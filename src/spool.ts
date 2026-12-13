/**
 * Durable offline spool for Tymeline writes.
 *
 * When a write cannot be delivered (network failure, or 429/503 after
 * retries), the client appends it to a JSON Lines spool file and
 * returns immediately; `flushSpool()` replays entries in order once
 * the server is reachable. The design mirrors the Python SDK:
 *
 * - entries are `{spool_id, seq, enqueued_at, kind, payload,
 *   idempotency_key}`, one JSON object per line, appended with fsync
 *   so a killed process loses nothing that was acknowledged as spooled;
 * - acknowledgements live in `${path}.ack.jsonl`, dead letters in
 *   `${path}.dead.jsonl`; pending work is entries minus acked, in
 *   `seq` order;
 * - files are created mode 0600 (spooled content is already redacted,
 *   but it is still the user's memory);
 * - when `TYMELINE_SPOOL_KEY` holds a base64 or hex 32-byte key,
 *   entry lines are AES-256-GCM encrypted as
 *   `{"enc":1,"nonce":b64,"ct":b64,"tag":b64}` (with `ct` carrying the
 *   tag appended, as in the Python SDK, so either SDK can read the
 *   other's spool). An invalid key throws {@link SpoolError} — the
 *   spool fails closed rather than writing plaintext the operator
 *   believed was encrypted.
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type SpoolKind =
  | "event"
  | "promotion"
  | "handover"
  | "remember_global";

const SPOOL_KINDS: readonly string[] = [
  "event",
  "promotion",
  "handover",
  "remember_global",
];

function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export interface SpoolEntry {
  spool_id: string;
  seq: number;
  enqueued_at: string;
  kind: SpoolKind;
  payload: Record<string, unknown>;
  idempotency_key: string;
}

export class SpoolError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "SpoolError";
  }
}

/** Parse a base64 or hex encoded 32-byte key; throws on anything else. */
export function parseSpoolKey(raw: string): Buffer {
  const trimmed = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    key = Buffer.from(trimmed, "base64");
  }
  if (key.length !== 32) {
    throw new SpoolError(
      "TYMELINE_SPOOL_KEY must decode to exactly 32 bytes " +
        "(base64 or hex); refusing to spool without valid encryption",
    );
  }
  return key;
}

export interface SpoolOptions {
  /**
   * Encryption key: a 32-byte Buffer, an encoded string, or null for
   * plaintext. When undefined, `TYMELINE_SPOOL_KEY` is consulted.
   */
  key?: Buffer | string | null;
}

export class Spool {
  readonly path: string;
  readonly ackPath: string;
  readonly deadPath: string;
  readonly lockPath: string;
  private readonly key: Buffer | null;

  constructor(filePath: string, options: SpoolOptions = {}) {
    this.path = filePath;
    this.ackPath = `${filePath}.ack.jsonl`;
    this.deadPath = `${filePath}.dead.jsonl`;
    this.lockPath = `${filePath}.lock.claim`;
    if (options.key === undefined) {
      const envKey = process.env.TYMELINE_SPOOL_KEY;
      this.key = envKey ? parseSpoolKey(envKey) : null;
    } else if (options.key === null) {
      this.key = null;
    } else if (typeof options.key === "string") {
      this.key = parseSpoolKey(options.key);
    } else {
      if (options.key.length !== 32) {
        throw new SpoolError("spool key must be exactly 32 bytes");
      }
      this.key = options.key;
    }
  }

  /** Whether entry lines are encrypted at rest. */
  get encrypted(): boolean {
    return this.key !== null;
  }

  /** Append a write to the spool and fsync before returning. */
  append(
    kind: SpoolKind,
    payload: Record<string, unknown>,
    idempotencyKey: string,
  ): SpoolEntry {
    if (!SPOOL_KINDS.includes(kind)) {
      throw new SpoolError(`unknown spool kind: ${kind}`);
    }
    // Rescan for the maximum seq on every append (as the Python SDK
    // does under its file lock) so concurrent processes sharing one
    // spool file cannot mint duplicate sequence numbers from a stale
    // in-memory counter. The claim-file lock makes the rescan+append
    // atomic across processes.
    return this.withLock(() => {
      const existing = this.readEntries();
      const maxSeq =
        existing.length > 0 ? Math.max(...existing.map((e) => e.seq)) : 0;
      const entry: SpoolEntry = {
        spool_id: randomUUID().replace(/-/g, ""),
        seq: maxSeq + 1,
        enqueued_at: utcNowIso(),
        kind,
        payload,
        idempotency_key: idempotencyKey,
      };
      this.appendLine(this.path, this.encode(entry));
      return entry;
    });
  }

  /** Entries not yet acknowledged, in sequence order. */
  pending(): SpoolEntry[] {
    const acked = this.readAcked();
    return this.readEntries().filter(
      (entry) => !acked.has(entry.spool_id),
    );
  }

  /** Number of entries awaiting replay. */
  pendingCount(): number {
    return this.pending().length;
  }

  /**
   * Map of spool_id → server result id for acked entries. Used at
   * replay time to resolve handover payload references to writes
   * spooled before their server ids existed.
   */
  ackedResults(): Map<string, string> {
    const results = new Map<string, string>();
    for (const line of this.readLines(this.ackPath)) {
      try {
        const parsed = JSON.parse(line) as {
          spool_id?: unknown;
          result_id?: unknown;
        };
        if (
          typeof parsed.spool_id === "string" &&
          typeof parsed.result_id === "string" &&
          parsed.result_id
        ) {
          results.set(parsed.spool_id, parsed.result_id);
        }
      } catch {
        // Torn ack line: ignore, as in readAcked.
      }
    }
    return results;
  }

  /** Record successful replay of an entry. */
  ack(spoolId: string, resultId?: string | null): void {
    this.appendLine(
      this.ackPath,
      JSON.stringify({
        spool_id: spoolId,
        result_id: resultId ?? null,
        acked_at: utcNowIso(),
      }),
    );
  }

  /**
   * Move an entry to the dead-letter file (permanent failure) and ack
   * it so it leaves the pending set. The full entry is preserved for
   * operator inspection and manual replay.
   */
  deadLetter(entry: SpoolEntry, error: Record<string, unknown>): void {
    const record = { entry, error, dead_at: utcNowIso() };
    this.appendLine(this.deadPath, this.encode(record));
    this.ack(entry.spool_id);
  }

  /**
   * Rewrite the spool keeping only pending entries, and clear the ack
   * file. Writes go to a temporary file that is fsynced and renamed
   * over the original, then the directory is fsynced.
   */
  compact(): void {
    this.withLock(() => {
      const pending = this.pending();
      this.rewriteFile(
        this.path,
        pending.map((entry) => this.encode(entry)),
      );
      this.rewriteFile(this.ackPath, []);
    });
  }

  /**
   * Inter-process lock via an O_EXCL claim file (Node has no flock).
   * Critical sections are short (one fsync), so a claim older than
   * 30s is treated as abandoned by a dead process and stolen; waiters
   * give up with SpoolError after 10s rather than spin forever. The
   * Python SDK locks `<spool>.lock` with flock/msvcrt; simultaneous
   * cross-language appends to one spool file are not mutually
   * excluded (sequential sharing, the supported pattern, is safe).
   */
  private withLock<T>(fn: () => T): T {
    this.ensureDir(this.path);
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        try {
          fs.writeSync(fd, `${process.pid}\n`);
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        try {
          const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
          if (age > 30_000) {
            fs.unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          continue; // claim vanished; retry
        }
        if (Date.now() > deadline) {
          throw new SpoolError("timed out waiting for spool lock");
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try {
      return fn();
    } finally {
      try {
        fs.unlinkSync(this.lockPath);
      } catch {
        // Already stolen as stale; nothing to release.
      }
    }
  }

  // -- internals ---------------------------------------------------------

  private readEntries(): SpoolEntry[] {
    const entries: SpoolEntry[] = [];
    for (const line of this.readLines(this.path)) {
      const decoded = this.decode(line);
      if (decoded && typeof decoded.spool_id === "string") {
        entries.push(decoded as unknown as SpoolEntry);
      }
    }
    entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    return entries;
  }

  private readAcked(): Set<string> {
    const acked = new Set<string>();
    for (const line of this.readLines(this.ackPath)) {
      try {
        const parsed = JSON.parse(line) as { spool_id?: unknown };
        if (typeof parsed.spool_id === "string") acked.add(parsed.spool_id);
      } catch {
        // Torn ack line from a crash mid-append: ignore it; the entry
        // stays pending and replay is idempotent.
      }
    }
    return acked;
  }

  private readLines(file: string): string[] {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new SpoolError(`cannot read spool file ${file}`, {
        cause: error,
      });
    }
    return content.split("\n").filter((line) => line.trim().length > 0);
  }

  private encode(record: object): string {
    if (!this.key) return JSON.stringify(record);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(record), "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    // `ct` carries ciphertext with the GCM tag appended (the Python
    // SDK's AESGCM envelope), and `tag` repeats the tag explicitly;
    // either SDK can therefore read the other's spool lines.
    return JSON.stringify({
      enc: 1,
      nonce: nonce.toString("base64"),
      ct: Buffer.concat([ciphertext, tag]).toString("base64"),
      tag: tag.toString("base64"),
    });
  }

  private decode(line: string): Record<string, unknown> | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Torn final line from a crash mid-append: the write was never
      // acknowledged as spooled, so dropping the fragment is safe.
      return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (record.enc !== 1) return record;
    if (!this.key) {
      throw new SpoolError(
        "spool contains encrypted entries but no TYMELINE_SPOOL_KEY is set",
      );
    }
    const nonce = Buffer.from(String(record.nonce), "base64");
    const ct = Buffer.from(String(record.ct), "base64");
    // Accept every envelope variant in the wild: `ct` as bare
    // ciphertext with a separate `tag` field, and `ct` with the tag
    // appended (the Python SDK's form, with or without `tag`).
    const attempts: { ciphertext: Buffer; tag: Buffer }[] = [];
    if (typeof record.tag === "string") {
      attempts.push({
        ciphertext: ct,
        tag: Buffer.from(record.tag, "base64"),
      });
    }
    if (ct.length > 16) {
      attempts.push({
        ciphertext: ct.subarray(0, ct.length - 16),
        tag: ct.subarray(ct.length - 16),
      });
    }
    for (const attempt of attempts) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", this.key, nonce);
        decipher.setAuthTag(attempt.tag);
        const plaintext = Buffer.concat([
          decipher.update(attempt.ciphertext),
          decipher.final(),
        ]).toString("utf8");
        return JSON.parse(plaintext) as Record<string, unknown>;
      } catch {
        // Try the next envelope interpretation.
      }
    }
    throw new SpoolError(
      "cannot decrypt spool entry (wrong TYMELINE_SPOOL_KEY or corrupt spool)",
    );
  }

  private ensureDir(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  }

  private appendLine(file: string, line: string): void {
    this.ensureDir(file);
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeSync(fd, `${line}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Best effort: the file was created 0600; chmod only tightens
      // pre-existing files on filesystems that support it.
    }
  }

  private rewriteFile(file: string, lines: string[]): void {
    this.ensureDir(file);
    const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const fd = fs.openSync(temp, "w", 0o600);
    try {
      for (const line of lines) fs.writeSync(fd, `${line}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // See appendLine.
    }
    try {
      // Directory fsync is best-effort: Node cannot open directory
      // handles on Windows. The spool's replay/idempotency design
      // tolerates a lost directory entry; file fsync above is the
      // load-bearing durability step.
      const dirFd = fs.openSync(path.dirname(file), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // See above.
    }
  }
}
