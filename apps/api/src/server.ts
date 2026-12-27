import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertAllowedUrl } from "@browseactra/runtime";
import { IdempotencyConflict, JobStore } from "./store.js";
import type { JobExecutor, JobStatus, OutputSchema } from "./types.js";
import { JobWorker, type WorkerOptions } from "./worker.js";

const MAX_BODY_BYTES = 65_536;
const TERMINAL = new Set(["completed", "failed", "cancelled", "indeterminate"]);
const VALID_STATUSES = new Set<JobStatus>([
  "queued",
  "running",
  "cancel_requested",
  "completed",
  "failed",
  "cancelled",
  "indeterminate",
]);
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect x="3" y="3" width="90" height="90" rx="23" fill="#101B2B"/><path d="M24 28h48M24 44h28M24 60h38" fill="none" stroke="#376381" stroke-width="3" stroke-linecap="round"/><path d="M28 66V35l20 13 20-20" fill="none" stroke="#2DD4BF" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="28" cy="35" r="5" fill="#E6FFFA"/><circle cx="48" cy="48" r="5" fill="#E6FFFA"/><circle cx="68" cy="28" r="5" fill="#E6FFFA"/></svg>';
const STATIC = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

export interface ApiCapabilities {
  mode?: "llm" | "offline";
  model?: string | null;
  allowMutations?: boolean;
  approvedMutationCount?: number;
  screenshotsEnabled?: boolean;
}

export interface ApiServerOptions extends WorkerOptions {
  databasePath: string;
  executor: JobExecutor;
  host?: string;
  port?: number;
  apiKey?: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  webRoot?: string;
  rateLimitPerMinute?: number;
  capabilities?: ApiCapabilities;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function sendError(response: ServerResponse, error: HttpError): void {
  sendJson(response, error.status, { error: { code: error.code, message: error.message } });
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const actual = Buffer.from(expected);
  return given.length === actual.length && timingSafeEqual(given, actual);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "unsupported_media_type", "Content-Type must be application/json");
  }
  if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
    throw new HttpError(413, "body_too_large", "Request body exceeds 64 KiB");
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES)
      throw new HttpError(413, "body_too_large", "Request body exceeds 64 KiB");
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_body", "Request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function outputSchema(value: unknown): OutputSchema | undefined {
  if (value === undefined) return undefined;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    JSON.stringify(value).length > 8_192
  ) {
    throw new HttpError(
      400,
      "invalid_output_schema",
      "outputSchema must be a bounded object schema",
    );
  }
  const schema = value as Record<string, unknown>;
  if (
    Object.keys(schema).some(
      (key) =>
        !["type", "properties", "required", "additionalProperties", "description"].includes(key),
    ) ||
    schema.type !== "object" ||
    !schema.properties ||
    typeof schema.properties !== "object" ||
    Array.isArray(schema.properties)
  ) {
    throw new HttpError(400, "invalid_output_schema", "Only flat object schemas are supported");
  }
  const properties = schema.properties as Record<string, unknown>;
  const names = Object.keys(properties).sort();
  if (
    !names.length ||
    names.length > 32 ||
    names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name))
  ) {
    throw new HttpError(
      400,
      "invalid_output_schema",
      "outputSchema must have 1 to 32 named properties",
    );
  }
  const normalized: OutputSchema = { type: "object", properties: {} };
  for (const name of names) {
    const property = properties[name];
    if (!property || typeof property !== "object" || Array.isArray(property)) {
      throw new HttpError(400, "invalid_output_schema", "Schema property must be an object");
    }
    const descriptor = property as Record<string, unknown>;
    if (
      Object.keys(descriptor).some((key) => !["type", "description"].includes(key)) ||
      !["string", "number", "boolean"].includes(String(descriptor.type))
    ) {
      throw new HttpError(
        400,
        "invalid_output_schema",
        "Schema property type must be string, number, or boolean",
      );
    }
    if (
      descriptor.description !== undefined &&
      (typeof descriptor.description !== "string" || descriptor.description.length > 256)
    ) {
      throw new HttpError(400, "invalid_output_schema", "Schema property description is too long");
    }
    normalized.properties[name] = {
      type: descriptor.type as "string" | "number" | "boolean",
      ...(descriptor.description === undefined
        ? {}
        : { description: descriptor.description as string }),
    };
  }
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((name) => typeof name !== "string" || !names.includes(name)) ||
      new Set(schema.required).size !== schema.required.length
    ) {
      throw new HttpError(
        400,
        "invalid_output_schema",
        "required must list unique declared properties",
      );
    }
    normalized.required = [...schema.required].sort();
  }
  if (schema.additionalProperties !== undefined) {
    if (schema.additionalProperties !== false)
      throw new HttpError(400, "invalid_output_schema", "additionalProperties must be false");
    normalized.additionalProperties = false;
  }
  if (schema.description !== undefined) {
    if (typeof schema.description !== "string" || schema.description.length > 256) {
      throw new HttpError(400, "invalid_output_schema", "Schema description is too long");
    }
    normalized.description = schema.description;
  }
  return normalized;
}

function validJobInput(body: Record<string, unknown>, allowedHosts: Set<string>) {
  const { instruction, url } = body;
  if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 4_000) {
    throw new HttpError(400, "invalid_instruction", "instruction must be 1 to 4000 characters");
  }
  if (typeof url !== "string" || url.length > 2_048) {
    throw new HttpError(400, "invalid_url", "url must be an HTTP or HTTPS URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, "invalid_url", "url must be an HTTP or HTTPS URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new HttpError(400, "invalid_url", "url must be an HTTP or HTTPS URL without credentials");
  }
  const normalizedHost = parsed.hostname.toLowerCase().replace(/\.$/, "");
  try {
    assertAllowedUrl(parsed.href, [...allowedHosts]);
  } catch {
    throw new HttpError(
      403,
      "target_not_allowed",
      "Target requires an explicit trusted host allowlist",
    );
  }
  if (!allowedHosts.has(normalizedHost)) {
    throw new HttpError(403, "target_not_allowed", "Target host is not in the allowlist");
  }
  return {
    instruction: instruction.trim(),
    url: parsed.href,
    outputSchema: outputSchema(body.outputSchema),
  };
}

function loopback(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function hostName(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  if (hostHeader.startsWith("[")) {
    const close = hostHeader.indexOf("]");
    return close < 0 ? null : hostHeader.slice(1, close);
  }
  return hostHeader.split(":", 1)[0] || null;
}

function integerParam(raw: string | null, fallback: number, max: number): number {
  if (raw === null) return fallback;
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < 0 || number > max) {
    throw new HttpError(400, "invalid_query", "Query parameter must be a nonnegative integer");
  }
  return number;
}

export function createApiServer(options: ApiServerOptions) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const nonLoopback = !loopback(host);
  if (nonLoopback && (!options.apiKey || options.apiKey.length < 24)) {
    throw new Error("Non-loopback bind requires an API key of at least 24 characters");
  }
  const allowedHosts = new Set(
    (options.allowedHosts ?? []).map((name) => name.toLowerCase().replace(/\.$/, "")),
  );
  if (nonLoopback && allowedHosts.size === 0) {
    throw new Error("Non-loopback bind requires an explicit target host allowlist");
  }
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const webRoot = options.webRoot ?? fileURLToPath(new URL("../../web/", import.meta.url));
  const store = new JobStore(options.databasePath);
  const worker = new JobWorker(store, options.executor, options);
  const rateLimit = options.rateLimitPerMinute ?? 120;
  if (!Number.isInteger(rateLimit) || rateLimit < 1)
    throw new Error("rateLimitPerMinute must be positive");
  const rates = new Map<string, { window: number; count: number }>();
  const streams = new Set<ServerResponse>();
  const capabilities = {
    version: "0.2.0",
    mode: options.capabilities?.mode ?? "offline",
    model: options.capabilities?.model ?? null,
    allowedHosts: [...allowedHosts].sort(),
    allowMutations: Boolean(options.capabilities?.allowMutations),
    approvedMutationCount: options.capabilities?.approvedMutationCount ?? 0,
    maxConcurrent: options.maxConcurrent ?? 2,
    screenshotsEnabled: options.capabilities?.screenshotsEnabled !== false,
  };

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const url = new URL(request.url ?? "/", "http://localhost");
      const path = url.pathname;
      const incomingHost = hostName(request.headers.host);
      if (loopback(host) && incomingHost && !loopback(incomingHost)) {
        throw new HttpError(403, "invalid_host", "Host is not allowed for a local API");
      }
      const origin = request.headers.origin;
      if (origin) {
        const isTls =
          "encrypted" in request.socket &&
          Boolean((request.socket as { encrypted?: boolean }).encrypted);
        const own = `${isTls ? "https" : "http"}://${request.headers.host}`;
        if (origin !== own && !allowedOrigins.has(origin)) {
          throw new HttpError(403, "origin_not_allowed", "Origin is not allowed");
        }
        response.setHeader("vary", "Origin");
        if (allowedOrigins.has(origin)) response.setHeader("access-control-allow-origin", origin);
      }
      if (method === "OPTIONS" && path.startsWith("/api/v1/")) {
        response.writeHead(204, {
          "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
          "access-control-allow-headers": "Authorization, Content-Type, Idempotency-Key",
          "access-control-max-age": "600",
        });
        response.end();
        return;
      }
      if (method === "GET" && path === "/favicon.svg") {
        response.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": "public, max-age=86400",
          "x-content-type-options": "nosniff",
        });
        response.end(FAVICON_SVG);
        return;
      }
      if (method === "GET" && STATIC.has(path)) {
        const [file, contentType] = STATIC.get(path)!;
        try {
          const content = await readFile(resolve(webRoot, file));
          response.writeHead(200, {
            "content-type": contentType,
            "content-security-policy":
              "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; base-uri 'none'; object-src 'none'",
            "x-content-type-options": "nosniff",
          });
          response.end(content);
        } catch {
          throw new HttpError(404, "not_found", "Page not found");
        }
        return;
      }
      if (method === "GET" && path === "/health") return sendJson(response, 200, { status: "ok" });
      if (method === "GET" && path === "/ready") {
        try {
          store.db.prepare("SELECT 1").get();
          return sendJson(response, 200, { status: "ready" });
        } catch {
          return sendJson(response, 503, { status: "not_ready" });
        }
      }
      if (!path.startsWith("/api/v1/")) throw new HttpError(404, "not_found", "Route not found");
      if (options.apiKey && !bearerMatches(request.headers.authorization, options.apiKey)) {
        throw new HttpError(401, "unauthorized", "Bearer API key required");
      }
      const ip = request.socket.remoteAddress ?? "unknown";
      const window = Math.floor(Date.now() / 60_000);
      const rate = rates.get(ip);
      const count = rate?.window === window ? rate.count + 1 : 1;
      rates.set(ip, { window, count });
      if (rates.size > 1_000) {
        for (const [key, value] of rates) if (value.window !== window) rates.delete(key);
      }
      response.setHeader("x-ratelimit-limit", String(rateLimit));
      response.setHeader("x-ratelimit-remaining", String(Math.max(0, rateLimit - count)));
      if (count > rateLimit) {
        response.setHeader("retry-after", String(60 - (Math.floor(Date.now() / 1000) % 60)));
        throw new HttpError(429, "rate_limited", "Rate limit exceeded");
      }

      if (path === "/api/v1/capabilities") {
        if (method !== "GET") throw new HttpError(405, "method_not_allowed", "Method not allowed");
        return sendJson(response, 200, capabilities);
      }
      if (path === "/api/v1/stats") {
        if (method !== "GET") throw new HttpError(405, "method_not_allowed", "Method not allowed");
        return sendJson(response, 200, store.stats());
      }
      if (path === "/api/v1/jobs") {
        if (method === "GET") {
          const limit = integerParam(url.searchParams.get("limit"), 50, 100);
          const rawStatus = url.searchParams.get("status");
          let status: JobStatus | undefined;
          if (rawStatus !== null && rawStatus !== "") {
            if (!VALID_STATUSES.has(rawStatus as JobStatus)) {
              throw new HttpError(400, "invalid_query", "Unsupported job status filter");
            }
            status = rawStatus as JobStatus;
          }
          const rawQuery = url.searchParams.get("q")?.trim();
          const q = rawQuery ? rawQuery.slice(0, 128) : undefined;
          return sendJson(response, 200, { jobs: store.list(limit, { status, q }) });
        }
        if (method === "POST") {
          const keyHeader = request.headers["idempotency-key"];
          const key = Array.isArray(keyHeader) ? null : keyHeader;
          if (key !== undefined && (key === null || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))) {
            throw new HttpError(
              400,
              "invalid_idempotency_key",
              "Idempotency-Key must be 1 to 128 safe characters",
            );
          }
          const input = validJobInput(await readJsonBody(request), allowedHosts);
          let created;
          try {
            created = store.create(input, key);
          } catch (error) {
            if (error instanceof IdempotencyConflict)
              throw new HttpError(409, "idempotency_conflict", error.message);
            throw error;
          }
          if (created.created) worker.wake();
          return sendJson(response, created.created ? 202 : 200, { job: created.job });
        }
        throw new HttpError(405, "method_not_allowed", "Method not allowed");
      }
      const match =
        /^\/api\/v1\/jobs\/([^/]+)(?:\/(cancel|retry|events|receipts|screenshots)(?:\/(\d+))?)?$/.exec(
          path,
        );
      if (!match) throw new HttpError(404, "not_found", "Route not found");
      const id = decodeURIComponent(match[1]);
      if (id.length > 128) throw new HttpError(404, "not_found", "Job not found");
      const job = store.get(id);
      if (!job) throw new HttpError(404, "not_found", "Job not found");
      const subroute = match[2];
      const artifactId = match[3];
      if (!subroute && method === "GET") return sendJson(response, 200, { job });
      if (!subroute && method === "DELETE") {
        const result = store.delete(id);
        if (result === "active") {
          throw new HttpError(409, "job_active", "Cancel the job before deleting it");
        }
        return sendJson(response, 200, { deleted: true, id });
      }
      if (subroute === "cancel" && method === "POST") {
        const updated = store.cancel(id)!;
        if (updated.status === "cancel_requested") worker.cancel(id);
        return sendJson(response, 200, { job: updated });
      }
      if (subroute === "retry" && method === "POST") {
        if (!TERMINAL.has(job.status)) {
          throw new HttpError(409, "job_active", "Only terminal jobs can be re-run");
        }
        const validated = validJobInput(
          {
            instruction: job.instruction,
            url: job.url,
            ...(job.outputSchema ? { outputSchema: job.outputSchema } : {}),
          },
          allowedHosts,
        );
        const created = store.create(validated);
        worker.wake();
        return sendJson(response, 202, { job: created.job });
      }
      if (subroute === "receipts" && method === "GET")
        return sendJson(response, 200, { receipts: store.receipts(id) });
      if (subroute === "screenshots" && method === "GET") {
        if (!artifactId) return sendJson(response, 200, { screenshots: store.screenshots(id) });
        const shot = store.getScreenshot(id, Number(artifactId));
        if (!shot) throw new HttpError(404, "not_found", "Screenshot not found");
        response.writeHead(200, {
          "content-type": shot.mimeType,
          "content-length": String(shot.bytes),
          "cache-control": "private, max-age=3600",
          "x-content-type-options": "nosniff",
        });
        response.end(shot.data);
        return;
      }
      if (subroute === "events" && method === "GET") {
        const after = integerParam(url.searchParams.get("after"), 0, Number.MAX_SAFE_INTEGER);
        if (!request.headers.accept?.includes("text/event-stream")) {
          return sendJson(response, 200, { events: store.events(id, after) });
        }
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-content-type-options": "nosniff",
        });
        streams.add(response);
        let cursor = after;
        let ended = false;
        let unsubscribe = () => {};
        const cleanup = () => {
          if (ended) return;
          ended = true;
          clearInterval(timer);
          unsubscribe();
          streams.delete(response);
        };
        const flush = () => {
          if (ended) return;
          for (const event of store.events(id, cursor)) {
            cursor = event.id;
            response.write(
              `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            );
          }
          const latest = store.get(id);
          if (!latest || TERMINAL.has(latest.status)) {
            cleanup();
            response.end();
          }
        };
        unsubscribe = store.subscribe(id, flush);
        const timer = setInterval(flush, 2_000);
        timer.unref();
        request.on("close", cleanup);
        flush();
        return;
      }
      throw new HttpError(405, "method_not_allowed", "Method not allowed");
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof HttpError) return sendError(response, error);
      // Avoid reflecting internal errors, file paths, or stored credentials to clients.
      sendError(response, new HttpError(500, "internal_error", "Internal server error"));
    }
  }

  const server: Server = createServer((request, response) => {
    void handle(request, response);
  });
  return {
    store,
    worker,
    server,
    async listen(): Promise<{ host: string; port: number; url: string }> {
      await new Promise<void>((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolveListen();
        });
      });
      worker.start();
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("API did not bind a TCP address");
      return {
        host,
        port: address.port,
        url: `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`,
      };
    },
    async close(): Promise<void> {
      await worker.close();
      for (const stream of streams) stream.end();
      if (server.listening) {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
      store.close();
    },
  };
}
