import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ActionReceipt,
  ActionReceiptInput,
  Job,
  JobEvent,
  JobInput,
  JobStats,
  JobStatus,
  OutputSchema,
  ScreenshotInput,
  ScreenshotMetadata,
  ScreenshotRecord,
} from "./types.js";

type RawJob = {
  id: string;
  instruction: string;
  url: string;
  output_schema_json: string | null;
  status: JobStatus;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  result_json: string | null;
  error: string | null;
  attempt: number;
  lease_token: number;
};

type RawEvent = { id: number; job_id: string; type: string; at: string; data_json: string };
type RawReceipt = {
  id: number;
  job_id: string;
  action_id: string;
  status: ActionReceiptInput["status"];
  at: string;
  data_json: string;
};
type RawScreenshotMeta = {
  id: number;
  job_id: string;
  action_id: string;
  label: string;
  url: string;
  mime_type: string;
  bytes: number;
  at: string;
};
type RawScreenshotRow = RawScreenshotMeta & { data: Uint8Array };

const MAX_SCREENSHOT_BYTES = 524_288;
const MAX_SCREENSHOTS_PER_JOB = 20;

const now = () => new Date().toISOString();
const parseJson = (value: string | null): unknown | null =>
  value === null ? null : JSON.parse(value);

function redactString(value: string): string {
  return value
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|bb_live_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g,
      "[REDACTED]",
    )
    .slice(0, 1_000);
}

function scrubUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.search = "";
    parsed.hash = "";
    return redactString(parsed.href);
  } catch {
    return redactString(value);
  }
}

/**
 * Recursively redacts secrets and bounds payload size while distinguishing
 * true reference cycles from harmless shared (DAG) references.
 */
function sanitize(value: unknown, ancestors = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value !== "object") return String(value).slice(0, 1_000);
  if (ancestors.has(value)) return "[REDACTED: circular]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 200).map((item) => sanitize(item, ancestors));
    }
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (/password|secret|token|authorization|cookie|api.?key|credential/i.test(key)) {
        output[key] = "[REDACTED]";
      } else {
        output[key] = sanitize(item, ancestors);
      }
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

function redact(value: unknown): unknown {
  const sanitized = sanitize(value);
  const json = JSON.stringify(sanitized);
  if (!json) return null;
  if (json.length > 16_384) return "[REDACTED: oversized evidence]";
  return JSON.parse(json) as unknown;
}

function toJob(raw: RawJob): Job {
  return {
    id: raw.id,
    instruction: raw.instruction,
    url: raw.url,
    outputSchema: raw.output_schema_json
      ? (JSON.parse(raw.output_schema_json) as OutputSchema)
      : undefined,
    status: raw.status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    startedAt: raw.started_at,
    finishedAt: raw.finished_at,
    result: parseJson(raw.result_json),
    error: raw.error,
    attempt: raw.attempt,
  };
}

export class IdempotencyConflict extends Error {
  constructor() {
    super("Idempotency key was already used for a different job input");
  }
}

export class JobStore {
  readonly db: DatabaseSync;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(path: string) {
    if (path !== ":memory:") {
      const directory = dirname(path);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      if (statSync(directory).mode & 0o077) {
        throw new Error("SQLite database directory must be private (mode 0700)");
      }
    }
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        instruction TEXT NOT NULL,
        url TEXT NOT NULL,
        output_schema_json TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        result_json TEXT,
        error TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        lease_token INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS jobs_queue_idx ON jobs(status, created_at);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        type TEXT NOT NULL,
        at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_job_idx ON events(job_id, id);
      CREATE TABLE IF NOT EXISTS receipts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        action_id TEXT NOT NULL,
        status TEXT NOT NULL,
        at TEXT NOT NULL,
        data_json TEXT NOT NULL,
        UNIQUE(job_id, action_id)
      );
      CREATE TABLE IF NOT EXISTS screenshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        action_id TEXT NOT NULL,
        label TEXT NOT NULL,
        url TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        data BLOB NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS screenshots_job_idx ON screenshots(job_id, id);
      PRAGMA user_version = 1;
    `);
  }

  subscribe(jobId: string, listener: () => void): () => void {
    let bucket = this.listeners.get(jobId);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(jobId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket!.delete(listener);
      if (bucket!.size === 0) this.listeners.delete(jobId);
    };
  }

  private notify(jobId: string): void {
    const bucket = this.listeners.get(jobId);
    if (!bucket) return;
    for (const listener of bucket) listener();
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private writeEvent(jobId: string, type: string, data: unknown = null): JobEvent {
    const at = now();
    const safeData = redact(data);
    const result = this.db
      .prepare("INSERT INTO events(job_id, type, at, data_json) VALUES (?, ?, ?, ?)")
      .run(jobId, type, at, JSON.stringify(safeData));
    return { id: Number(result.lastInsertRowid), jobId, type, at, data: safeData };
  }

  create(input: JobInput, idempotencyKey?: string): { job: Job; created: boolean } {
    return this.transaction(() => {
      if (idempotencyKey) {
        const existing = this.db
          .prepare("SELECT * FROM jobs WHERE idempotency_key = ?")
          .get(idempotencyKey) as RawJob | undefined;
        if (existing) {
          if (
            existing.instruction !== input.instruction ||
            existing.url !== input.url ||
            existing.output_schema_json !==
              (input.outputSchema ? JSON.stringify(input.outputSchema) : null)
          )
            throw new IdempotencyConflict();
          return { job: toJob(existing), created: false };
        }
      }
      const id = randomUUID();
      const at = now();
      this.db
        .prepare(`INSERT INTO jobs(id, idempotency_key, instruction, url, output_schema_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(
          id,
          idempotencyKey ?? null,
          input.instruction,
          input.url,
          input.outputSchema ? JSON.stringify(input.outputSchema) : null,
          at,
          at,
        );
      this.writeEvent(id, "queued");
      return { job: this.get(id)!, created: true };
    });
  }

  get(id: string): Job | null {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as RawJob | undefined;
    return row ? toJob(row) : null;
  }

  list(limit = 50, filter?: { status?: JobStatus; q?: string }): Job[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.q) {
      const pattern = `%${filter.q.slice(0, 128).replace(/[%_\\]/g, "\\$&")}%`;
      clauses.push(
        "(instruction LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params) as RawJob[];
    return rows.map(toJob);
  }

  delete(id: string): "deleted" | "not_found" | "active" {
    const outcome = this.transaction<"deleted" | "not_found" | "active">(() => {
      const row = this.db.prepare("SELECT status FROM jobs WHERE id = ?").get(id) as
        | { status: JobStatus }
        | undefined;
      if (!row) return "not_found";
      if (
        row.status === "queued" ||
        row.status === "running" ||
        row.status === "cancel_requested"
      ) {
        return "active";
      }
      this.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
      return "deleted";
    });
    if (outcome === "deleted") this.notify(id);
    return outcome;
  }

  stats(): JobStats {
    const counts: Record<JobStatus, number> = {
      queued: 0,
      running: 0,
      cancel_requested: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      indeterminate: 0,
    };
    const statusRows = this.db
      .prepare("SELECT status, COUNT(*) AS count FROM jobs GROUP BY status")
      .all() as { status: JobStatus; count: number }[];
    let total = 0;
    for (const row of statusRows) {
      if (row.status in counts) counts[row.status] = Number(row.count);
      total += Number(row.count);
    }
    const receiptRow = this.db
      .prepare(
        "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'verified' THEN 1 ELSE 0 END) AS verified FROM receipts",
      )
      .get() as { total: number; verified: number | null };
    const totalReceipts = Number(receiptRow?.total ?? 0);
    const verifiedReceipts = Number(receiptRow?.verified ?? 0);
    const durationRow = this.db
      .prepare(
        `SELECT AVG((julianday(finished_at) - julianday(started_at)) * 86400000.0) AS avg_ms
         FROM jobs WHERE started_at IS NOT NULL AND finished_at IS NOT NULL`,
      )
      .get() as { avg_ms: number | null };
    const screenshotRow = this.db.prepare("SELECT COUNT(*) AS total FROM screenshots").get() as {
      total: number;
    };
    return {
      total,
      ...counts,
      verifiedReceipts,
      totalReceipts,
      verificationRate:
        totalReceipts > 0 ? Math.round((verifiedReceipts / totalReceipts) * 1000) / 10 : null,
      avgDurationMs:
        durationRow?.avg_ms !== null && Number.isFinite(durationRow?.avg_ms)
          ? Math.round(durationRow.avg_ms)
          : null,
      totalScreenshots: Number(screenshotRow?.total ?? 0),
    };
  }

  events(jobId: string, after = 0, limit = 500): JobEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE job_id = ? AND id > ? ORDER BY id LIMIT ?")
      .all(jobId, after, limit) as RawEvent[];
    return rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      type: row.type,
      at: row.at,
      data: JSON.parse(row.data_json),
    }));
  }

  receipts(jobId: string): ActionReceipt[] {
    const rows = this.db
      .prepare("SELECT * FROM receipts WHERE job_id = ? ORDER BY id LIMIT 500")
      .all(jobId) as RawReceipt[];
    return rows.map((row) => ({
      ...(JSON.parse(row.data_json) as Record<string, unknown>),
      id: row.id,
      jobId: row.job_id,
      actionId: row.action_id,
      status: row.status,
      at: row.at,
    }));
  }

  screenshots(jobId: string): ScreenshotMetadata[] {
    const rows = this.db
      .prepare(
        "SELECT id, job_id, action_id, label, url, mime_type, bytes, at FROM screenshots WHERE job_id = ? ORDER BY id LIMIT ?",
      )
      .all(jobId, MAX_SCREENSHOTS_PER_JOB) as RawScreenshotMeta[];
    return rows.map((row) => ({
      id: row.id,
      jobId: row.job_id,
      actionId: row.action_id,
      label: row.label,
      url: row.url,
      mimeType: row.mime_type,
      bytes: row.bytes,
      at: row.at,
    }));
  }

  getScreenshot(jobId: string, screenshotId: number): ScreenshotRecord | null {
    const row = this.db
      .prepare(
        "SELECT id, job_id, action_id, label, url, mime_type, bytes, data, at FROM screenshots WHERE job_id = ? AND id = ?",
      )
      .get(jobId, screenshotId) as RawScreenshotRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      jobId: row.job_id,
      actionId: row.action_id,
      label: row.label,
      url: row.url,
      mimeType: row.mime_type,
      bytes: row.bytes,
      at: row.at,
      data: row.data,
    };
  }

  appendScreenshot(
    id: string,
    token: number,
    screenshot: ScreenshotInput,
  ): ScreenshotMetadata | null {
    const saved = this.transaction<ScreenshotMetadata | null>(() => {
      if (!this.ownsLease(id, token)) return null;
      if (screenshot.bytes.byteLength === 0 || screenshot.bytes.byteLength > MAX_SCREENSHOT_BYTES) {
        return null;
      }
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS count FROM screenshots WHERE job_id = ?")
        .get(id) as { count: number };
      if (Number(countRow.count) >= MAX_SCREENSHOTS_PER_JOB) return null;
      const at = now();
      const safeUrl = scrubUrl(screenshot.url);
      const safeLabel = redactString(screenshot.label).slice(0, 120);
      const safeActionId = redactString(screenshot.actionId).slice(0, 128);
      const result = this.db
        .prepare(
          `INSERT INTO screenshots(job_id, action_id, label, url, mime_type, bytes, data, at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          safeActionId,
          safeLabel,
          safeUrl,
          screenshot.mimeType,
          screenshot.bytes.byteLength,
          screenshot.bytes,
          at,
        );
      return {
        id: Number(result.lastInsertRowid),
        jobId: id,
        actionId: safeActionId,
        label: safeLabel,
        url: safeUrl,
        mimeType: screenshot.mimeType,
        bytes: screenshot.bytes.byteLength,
        at,
      };
    });
    if (saved) this.notify(id);
    return saved;
  }

  claim(owner: string, leaseMs: number): { job: Job; token: number } | null {
    return this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1")
        .get() as RawJob | undefined;
      if (!row) return null;
      const at = now();
      const token = row.lease_token + 1;
      const result = this.db
        .prepare(`UPDATE jobs SET status='running', updated_at=?, started_at=?, attempt=attempt+1,
        lease_token=?, lease_owner=?, lease_expires_at=? WHERE id=? AND status='queued'`)
        .run(at, at, token, owner, Date.now() + leaseMs, row.id);
      if (result.changes !== 1) return null;
      this.writeEvent(row.id, "running", { attempt: row.attempt + 1 });
      return { job: this.get(row.id)!, token };
    });
  }

  heartbeat(id: string, token: number, owner: string, leaseMs: number): boolean {
    const result = this.db
      .prepare(`UPDATE jobs SET lease_expires_at=? WHERE id=? AND lease_token=? AND lease_owner=?
      AND status IN ('running','cancel_requested') AND lease_expires_at >= ?`)
      .run(Date.now() + leaseMs, id, token, owner, Date.now());
    return result.changes === 1;
  }

  leaseStatus(id: string, token: number, owner: string): "running" | "cancel_requested" | null {
    const row = this.db
      .prepare(`SELECT status FROM jobs WHERE id=? AND lease_token=?
      AND lease_owner=? AND lease_expires_at>=?`)
      .get(id, token, owner, Date.now()) as { status: string } | undefined;
    return row?.status === "running" || row?.status === "cancel_requested" ? row.status : null;
  }

  cancel(id: string): Job | null {
    let changed = false;
    const job = this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as RawJob | undefined;
      if (!row) return null;
      if (row.status === "queued" || row.status === "running") {
        const status = row.status === "queued" ? "cancelled" : "cancel_requested";
        const at = now();
        this.db
          .prepare("UPDATE jobs SET status=?, updated_at=?, finished_at=? WHERE id=?")
          .run(status, at, status === "cancelled" ? at : null, id);
        this.writeEvent(id, status);
        changed = true;
      }
      return this.get(id);
    });
    if (changed) this.notify(id);
    return job;
  }

  appendEvent(id: string, token: number, type: string, data?: unknown): JobEvent | null {
    const event = this.transaction(() => {
      if (!this.ownsLease(id, token)) return null;
      return this.writeEvent(id, type, data);
    });
    if (event) this.notify(id);
    return event;
  }

  appendReceipt(id: string, token: number, receipt: ActionReceiptInput): ActionReceipt | null {
    const saved = this.transaction(() => {
      if (!this.ownsLease(id, token)) return null;
      const at = now();
      const safe = redact({
        precondition: receipt.precondition,
        postcondition: receipt.postcondition,
        metadata: receipt.metadata,
      }) as Record<string, unknown>;
      const result = this.db
        .prepare(`INSERT OR IGNORE INTO receipts(job_id, action_id, status, at, data_json)
        VALUES (?, ?, ?, ?, ?)`)
        .run(id, receipt.actionId, receipt.status, at, JSON.stringify(safe));
      if (result.changes === 0) {
        const existing = this.db
          .prepare("SELECT * FROM receipts WHERE job_id = ? AND action_id = ?")
          .get(id, receipt.actionId) as RawReceipt | undefined;
        if (!existing) return null;
        return {
          ...(JSON.parse(existing.data_json) as Record<string, unknown>),
          id: existing.id,
          jobId: existing.job_id,
          actionId: existing.action_id,
          status: existing.status,
          at: existing.at,
        };
      }
      this.writeEvent(id, "receipt", { actionId: receipt.actionId, status: receipt.status });
      return {
        ...safe,
        id: Number(result.lastInsertRowid),
        jobId: id,
        actionId: receipt.actionId,
        status: receipt.status,
        at,
      };
    });
    if (saved) this.notify(id);
    return saved;
  }

  private ownsLease(id: string, token: number): boolean {
    const row = this.db
      .prepare(`SELECT 1 FROM jobs WHERE id=? AND lease_token=?
      AND status IN ('running','cancel_requested') AND lease_expires_at >= ?`)
      .get(id, token, Date.now());
    return Boolean(row);
  }

  finish(
    id: string,
    token: number,
    status: "completed" | "failed" | "indeterminate",
    result?: unknown,
    error?: string,
  ): boolean {
    const committed = this.transaction(() => {
      const row = this.db
        .prepare("SELECT status FROM jobs WHERE id=? AND lease_token=? AND lease_expires_at >= ?")
        .get(id, token, Date.now()) as { status: JobStatus } | undefined;
      if (!row || (row.status !== "running" && row.status !== "cancel_requested")) return false;
      const finalStatus = row.status === "cancel_requested" ? "indeterminate" : status;
      const at = now();
      const safeError = error === undefined ? null : String(redact(error)).slice(0, 500);
      const safeResult = result === undefined ? null : JSON.stringify(redact(result));
      const update = this.db
        .prepare(`UPDATE jobs SET status=?, updated_at=?, finished_at=?, result_json=?, error=?,
        lease_owner=NULL, lease_expires_at=NULL WHERE id=? AND lease_token=? AND status=?`)
        .run(finalStatus, at, at, safeResult, safeError, id, token, row.status);
      if (update.changes !== 1) return false;
      this.writeEvent(id, finalStatus, safeError ? { error: safeError } : null);
      return true;
    });
    if (committed) this.notify(id);
    return committed;
  }

  recoverExpired(): number {
    const recoveredIds = this.transaction(() => {
      const rows = this.db
        .prepare(`SELECT id FROM jobs WHERE status IN ('running','cancel_requested')
        AND lease_expires_at < ?`)
        .all(Date.now()) as { id: string }[];
      for (const row of rows) {
        const at = now();
        this.db
          .prepare(`UPDATE jobs SET status='indeterminate', updated_at=?, finished_at=?,
          error='Worker lease expired before confirming the browser action', lease_owner=NULL, lease_expires_at=NULL,
          lease_token=lease_token+1 WHERE id=?`)
          .run(at, at, row.id);
        this.writeEvent(row.id, "indeterminate", { reason: "lease_expired" });
      }
      return rows.map((row) => row.id);
    });
    for (const id of recoveredIds) this.notify(id);
    return recoveredIds.length;
  }
}
