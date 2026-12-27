export type JobStatus =
  | "queued"
  | "running"
  | "cancel_requested"
  | "completed"
  | "failed"
  | "cancelled"
  | "indeterminate";

export interface Job {
  id: string;
  instruction: string;
  url: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  attempt?: number;
  outputSchema?: unknown;
  result?: unknown;
  error?: string | null;
}

export interface CreateJobRequest {
  instruction: string;
  url: string;
  outputSchema?: unknown;
  idempotencyKey?: string;
}

export interface JobEvent {
  id: number;
  jobId: string;
  type: string;
  at: string;
  data: unknown;
}

export interface ActionReceipt {
  id: number;
  jobId: string;
  actionId: string;
  status: "verified" | "rejected" | "indeterminate";
  at: string;
  precondition?: unknown;
  postcondition?: unknown;
  metadata?: unknown;
}

export interface ScreenshotArtifact {
  id: number;
  jobId: string;
  actionId: string;
  label: string;
  url: string;
  mimeType: string;
  bytes: number;
  at: string;
}

export interface ServerCapabilities {
  version: string;
  mode: "llm" | "offline";
  model: string | null;
  allowedHosts: string[];
  allowMutations: boolean;
  approvedMutationCount: number;
  maxConcurrent: number;
  screenshotsEnabled: boolean;
}

export interface ServerStats {
  total: number;
  queued: number;
  running: number;
  cancel_requested: number;
  completed: number;
  failed: number;
  cancelled: number;
  indeterminate: number;
  verifiedReceipts: number;
  totalReceipts: number;
  verificationRate: number | null;
  avgDurationMs: number | null;
  totalScreenshots: number;
}

export interface ListJobsOptions {
  limit?: number;
  status?: JobStatus;
  q?: string;
  signal?: AbortSignal;
}

export class BrowseActraApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "BrowseActraApiError";
  }
}

export class BrowseActraClient {
  readonly capabilities: (signal?: AbortSignal) => Promise<ServerCapabilities>;
  readonly stats: (signal?: AbortSignal) => Promise<ServerStats>;
  readonly jobs: {
    create: (input: CreateJobRequest, signal?: AbortSignal) => Promise<Job>;
    list: (optionsOrSignal?: ListJobsOptions | AbortSignal) => Promise<Job[]>;
    get: (id: string, signal?: AbortSignal) => Promise<Job>;
    cancel: (id: string, signal?: AbortSignal) => Promise<Job>;
    retry: (id: string, signal?: AbortSignal) => Promise<Job>;
    delete: (id: string, signal?: AbortSignal) => Promise<void>;
    events: (id: string, signal?: AbortSignal) => Promise<JobEvent[]>;
    receipts: (id: string, signal?: AbortSignal) => Promise<ActionReceipt[]>;
    screenshots: (id: string, signal?: AbortSignal) => Promise<ScreenshotArtifact[]>;
    wait: (
      id: string,
      options?: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal },
    ) => Promise<Job>;
  };

  constructor(
    private readonly options: { baseUrl: string; apiKey?: string; fetch?: typeof fetch },
  ) {
    if (!/^https?:\/\//.test(options.baseUrl)) throw new TypeError("baseUrl must be an HTTP URL");
    this.capabilities = (signal) =>
      this.request<ServerCapabilities>("GET", "/api/v1/capabilities", undefined, signal);
    this.stats = (signal) => this.request<ServerStats>("GET", "/api/v1/stats", undefined, signal);
    this.jobs = {
      create: async ({ idempotencyKey, ...input }, signal) =>
        (await this.request<{ job: Job }>("POST", "/api/v1/jobs", input, signal, idempotencyKey))
          .job,
      list: async (optionsOrSignal) => {
        const isSignal = optionsOrSignal instanceof AbortSignal;
        const opts: ListJobsOptions = isSignal
          ? { signal: optionsOrSignal }
          : (optionsOrSignal ?? {});
        const params = new URLSearchParams();
        if (opts.limit !== undefined) params.set("limit", String(opts.limit));
        if (opts.status) params.set("status", opts.status);
        if (opts.q) params.set("q", opts.q);
        const query = params.toString();
        return (
          await this.request<{ jobs: Job[] }>(
            "GET",
            `/api/v1/jobs${query ? `?${query}` : ""}`,
            undefined,
            opts.signal,
          )
        ).jobs;
      },
      get: async (id, signal) =>
        (
          await this.request<{ job: Job }>(
            "GET",
            `/api/v1/jobs/${encodeURIComponent(id)}`,
            undefined,
            signal,
          )
        ).job,
      cancel: async (id, signal) =>
        (
          await this.request<{ job: Job }>(
            "POST",
            `/api/v1/jobs/${encodeURIComponent(id)}/cancel`,
            undefined,
            signal,
          )
        ).job,
      retry: async (id, signal) =>
        (
          await this.request<{ job: Job }>(
            "POST",
            `/api/v1/jobs/${encodeURIComponent(id)}/retry`,
            undefined,
            signal,
          )
        ).job,
      delete: async (id, signal) => {
        await this.request<{ deleted: boolean }>(
          "DELETE",
          `/api/v1/jobs/${encodeURIComponent(id)}`,
          undefined,
          signal,
        );
      },
      events: async (id, signal) =>
        (
          await this.request<{ events: JobEvent[] }>(
            "GET",
            `/api/v1/jobs/${encodeURIComponent(id)}/events`,
            undefined,
            signal,
          )
        ).events,
      receipts: async (id, signal) =>
        (
          await this.request<{ receipts: ActionReceipt[] }>(
            "GET",
            `/api/v1/jobs/${encodeURIComponent(id)}/receipts`,
            undefined,
            signal,
          )
        ).receipts,
      screenshots: async (id, signal) =>
        (
          await this.request<{ screenshots: ScreenshotArtifact[] }>(
            "GET",
            `/api/v1/jobs/${encodeURIComponent(id)}/screenshots`,
            undefined,
            signal,
          )
        ).screenshots,
      wait: (id, options) => this.wait(id, options),
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<T> {
    const response = await (this.options.fetch ?? fetch)(new URL(path, this.options.baseUrl), {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error =
        payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
      const message =
        error && typeof error === "object" && "message" in error
          ? String(error.message)
          : `HTTP ${response.status}`;
      throw new BrowseActraApiError(response.status, message);
    }
    return payload as T;
  }

  private async wait(
    id: string,
    options: { intervalMs?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Job> {
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    while (true) {
      options.signal?.throwIfAborted();
      const job = await this.jobs.get(id, options.signal);
      if (["completed", "failed", "cancelled", "indeterminate"].includes(job.status)) return job;
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for job ${id}`);
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(options.signal?.reason);
        };
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, options.intervalMs ?? 250);
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}
