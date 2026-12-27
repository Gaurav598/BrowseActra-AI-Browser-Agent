const elements = {
  accessPanel: document.querySelector("#access-panel"),
  apiKey: document.querySelector("#api-key"),
  apiVersion: document.querySelector("#api-version"),
  applyKey: document.querySelector("#apply-key"),
  cancelJob: document.querySelector("#cancel-job"),
  capabilitiesBar: document.querySelector("#capabilities-bar"),
  connectionDot: document.querySelector("#connection-dot"),
  connectionLabel: document.querySelector("#connection-label"),
  copyOutput: document.querySelector("#copy-output"),
  countEvents: document.querySelector("#count-events"),
  countReceipts: document.querySelector("#count-receipts"),
  countScreenshots: document.querySelector("#count-screenshots"),
  deleteJob: document.querySelector("#delete-job"),
  detailDuration: document.querySelector("#detail-duration"),
  detailId: document.querySelector("#detail-id"),
  detailInstruction: document.querySelector("#detail-instruction"),
  detailStarted: document.querySelector("#detail-started"),
  detailStatus: document.querySelector("#detail-status"),
  detailTokens: document.querySelector("#detail-tokens"),
  detailUrl: document.querySelector("#detail-url"),
  downloadOutput: document.querySelector("#download-output"),
  eventList: document.querySelector("#event-list"),
  eventsEmpty: document.querySelector("#events-empty"),
  fixturePreset: document.querySelector("#fixture-preset"),
  idempotencyKey: document.querySelector("#idempotency-key"),
  inspectorContent: document.querySelector("#inspector-content"),
  inspectorEmpty: document.querySelector("#inspector-empty"),
  instruction: document.querySelector("#instruction"),
  jobError: document.querySelector("#job-error"),
  jobForm: document.querySelector("#job-form"),
  jobList: document.querySelector("#job-list"),
  jobOutput: document.querySelector("#job-output"),
  jobSearch: document.querySelector("#job-search"),
  jobsEmpty: document.querySelector("#jobs-empty"),
  kpiActive: document.querySelector("#kpi-active"),
  kpiLatency: document.querySelector("#kpi-latency"),
  kpiOutcomes: document.querySelector("#kpi-outcomes"),
  kpiReceiptsSub: document.querySelector("#kpi-receipts-sub"),
  kpiShots: document.querySelector("#kpi-shots"),
  kpiSuccess: document.querySelector("#kpi-success"),
  kpiTotal: document.querySelector("#kpi-total"),
  kpiVerified: document.querySelector("#kpi-verified"),
  lightbox: document.querySelector("#lightbox"),
  lightboxClose: document.querySelector("#lightbox-close"),
  lightboxImg: document.querySelector("#lightbox-img"),
  lightboxLabel: document.querySelector("#lightbox-label"),
  lightboxMeta: document.querySelector("#lightbox-meta"),
  message: document.querySelector("#message"),
  modePill: document.querySelector("#mode-pill"),
  outputEmpty: document.querySelector("#output-empty"),
  outputSchema: document.querySelector("#output-schema"),
  outputToolbar: document.querySelector("#output-toolbar"),
  policyNote: document.querySelector("#policy-note"),
  receiptList: document.querySelector("#receipt-list"),
  receiptsEmpty: document.querySelector("#receipts-empty"),
  refreshJobs: document.querySelector("#refresh-jobs"),
  retryJob: document.querySelector("#retry-job"),
  screenshotGrid: document.querySelector("#screenshot-grid"),
  screenshotsEmpty: document.querySelector("#screenshots-empty"),
  streamPill: document.querySelector("#stream-pill"),
  submitJob: document.querySelector("#submit-job"),
  targetUrl: document.querySelector("#target-url"),
};

const TABS = ["progress", "screenshots", "receipts", "output"];
const TERMINAL = new Set(["completed", "failed", "cancelled", "indeterminate"]);

let selectedId = null;
let selectedJob = null;
let activeTab = "progress";
let activeFilter = "all";
let searchQuery = "";
let refreshTimer = null;
let searchTimer = null;
let streamController = null;
let streamJobId = null;
let deleteArmedId = null;
let deleteArmTimer = null;
let blobUrls = [];
let renderedShotsKey = "";

function setMessage(text, isError = false) {
  elements.message.textContent = text;
  elements.message.classList.toggle("error", isError);
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function authHeaders(extra = {}) {
  const headers = new Headers(extra);
  const key = elements.apiKey.value.trim();
  if (key) headers.set("Authorization", `Bearer ${key}`);
  return headers;
}

async function request(path, options = {}) {
  const headers = authHeaders(options.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  if (options.body) headers.set("Content-Type", "application/json");

  const response = await fetch(path, { ...options, headers, cache: "no-store" });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401) {
      elements.accessPanel.open = true;
      elements.apiKey.focus();
    }
    const detail =
      payload?.error?.message ??
      (typeof payload?.error === "string" ? payload.error : null) ??
      payload?.message ??
      response.statusText;
    const error = new Error(`${response.status}: ${detail}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function statusClass(status) {
  return `status status-${String(status ?? "unknown").replace(/[^a-z_]/g, "")}`;
}

function displayStatus(status) {
  return String(status ?? "unknown").replaceAll("_", " ");
}

function displayTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function durationText(start, end) {
  if (!start || !end) return "—";
  const ms = new Date(end).getTime() - new Date(start).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function formatJSON(value) {
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  return JSON.stringify(value, null, 2);
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function clearBlobUrls() {
  for (const url of blobUrls) URL.revokeObjectURL(url);
  blobUrls = [];
}

function makePill(text, className = "pill subtle") {
  const pill = document.createElement("span");
  pill.className = className;
  pill.textContent = text;
  return pill;
}

function renderCapabilities(caps) {
  elements.capabilitiesBar.replaceChildren();
  const isLlm = caps.mode === "llm";
  elements.modePill.hidden = false;
  elements.modePill.textContent = isLlm ? `LLM: ${caps.model ?? "configured"}` : "Offline mode";
  elements.modePill.className = isLlm ? "pill llm" : "pill subtle";
  elements.apiVersion.textContent = caps.version ? `v${caps.version}` : "";

  elements.capabilitiesBar.append(
    makePill(
      isLlm ? `Model: ${caps.model ?? "configured"}` : "Deterministic offline mode",
      isLlm ? "pill llm" : "pill subtle",
    ),
    makePill(
      caps.allowedHosts.length > 0
        ? `Hosts: ${caps.allowedHosts.join(", ")}`
        : "No hosts allowlisted",
      caps.allowedHosts.length > 0 ? "pill subtle" : "pill warn",
    ),
    makePill(
      caps.allowMutations
        ? `Mutations: ${caps.approvedMutationCount} approved`
        : "Mutations: read-only",
      caps.allowMutations ? "pill warn" : "pill subtle",
    ),
    makePill(caps.screenshotsEnabled ? "Screenshots: ON" : "Screenshots: OFF"),
    makePill(`Workers: ${caps.maxConcurrent}`),
  );

  elements.policyNote.textContent =
    caps.allowedHosts.length > 0
      ? `Allowlisted hosts: ${caps.allowedHosts.join(", ")}. ${caps.allowMutations ? `${caps.approvedMutationCount} mutation rule(s) approved.` : "Mutations are read-only by default."}`
      : "No browser target hosts are allowlisted yet. Set BROWSEACTRA_ALLOWED_HOSTS on the server.";

  const hasFixture = caps.allowedHosts.includes("fixture");
  const hasLoopback = caps.allowedHosts.includes("127.0.0.1");
  elements.fixturePreset.hidden = !(hasFixture || hasLoopback);
  if (hasFixture) {
    elements.fixturePreset.dataset.url = "http://fixture:4173/demo.html";
    if (
      elements.targetUrl.value === "https://example.com" &&
      !caps.allowedHosts.includes("example.com")
    ) {
      elements.targetUrl.value = "http://fixture:4173/demo.html";
    }
  } else if (hasLoopback) {
    elements.fixturePreset.dataset.url = "http://127.0.0.1:4173/demo.html";
  }
}

function renderStats(stats) {
  elements.kpiTotal.textContent = String(stats.total);
  const active = stats.queued + stats.running + stats.cancel_requested;
  elements.kpiActive.textContent = `${active} active · ${stats.queued} queued`;

  const finished = stats.completed + stats.failed + stats.cancelled + stats.indeterminate;
  const successRate = finished > 0 ? `${Math.round((stats.completed / finished) * 100)}%` : "—";
  elements.kpiSuccess.textContent = successRate;
  elements.kpiOutcomes.textContent = `${stats.completed} ok · ${stats.failed} failed · ${stats.indeterminate} uncertain`;

  elements.kpiVerified.textContent =
    stats.verificationRate !== null ? `${stats.verificationRate}%` : "—";
  elements.kpiReceiptsSub.textContent = `${stats.verifiedReceipts}/${stats.totalReceipts} verified`;

  elements.kpiLatency.textContent =
    stats.avgDurationMs !== null
      ? stats.avgDurationMs < 1000
        ? `${stats.avgDurationMs} ms`
        : `${(stats.avgDurationMs / 1000).toFixed(2)} s`
      : "—";
  elements.kpiShots.textContent = `${stats.totalScreenshots} screenshot(s)`;
}

function renderJobs(jobs) {
  elements.jobList.replaceChildren();
  elements.jobsEmpty.hidden = jobs.length > 0;
  for (const job of jobs) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "job-item";
    button.classList.toggle("selected", job.id === selectedId);
    button.setAttribute("aria-current", job.id === selectedId ? "true" : "false");

    const top = document.createElement("span");
    top.className = "job-item-top";
    const title = document.createElement("strong");
    title.textContent = job.instruction || "Untitled job";
    const badge = document.createElement("span");
    badge.className = statusClass(job.status);
    badge.textContent = displayStatus(job.status);
    top.append(title, badge);

    const meta = document.createElement("span");
    meta.className = "job-item-meta";
    let host = job.url;
    try {
      host = new URL(job.url).host;
    } catch {
      // keep raw URL text
    }
    const elapsed = durationText(job.startedAt, job.finishedAt);
    meta.textContent = `${host} · ${displayTime(job.createdAt)}${elapsed !== "—" ? ` · ${elapsed}` : ""}`;
    button.append(top, meta);
    button.addEventListener("click", () => selectJob(job.id));
    item.append(button);
    elements.jobList.append(item);
  }
}

function renderJob(job) {
  selectedJob = job;
  elements.inspectorEmpty.hidden = true;
  elements.inspectorContent.hidden = false;
  elements.detailId.textContent = job.id;
  elements.detailInstruction.textContent = job.instruction;
  elements.detailStatus.textContent = displayStatus(job.status);
  elements.detailStatus.className = statusClass(job.status);
  elements.detailStarted.textContent = displayTime(job.startedAt ?? job.createdAt);
  elements.detailDuration.textContent = durationText(job.startedAt, job.finishedAt);
  const url = safeHttpUrl(job.url);
  elements.detailUrl.textContent = url ?? String(job.url ?? "");
  if (url) elements.detailUrl.href = url;
  else elements.detailUrl.removeAttribute("href");

  const isTerminal = TERMINAL.has(job.status);
  const isCancelling = job.status === "cancel_requested";
  elements.cancelJob.hidden = !["queued", "running", "cancel_requested"].includes(job.status);
  elements.cancelJob.disabled = isCancelling;
  elements.cancelJob.textContent = isCancelling ? "Cancelling…" : "Cancel job";
  elements.retryJob.hidden = !isTerminal;
  elements.deleteJob.hidden = !isTerminal;
  if (deleteArmedId !== job.id) elements.deleteJob.textContent = "Delete";

  const hasResult = job.result !== null && job.result !== undefined;
  elements.outputToolbar.hidden = !hasResult;
  elements.jobOutput.hidden = !hasResult;
  elements.jobOutput.textContent = hasResult ? formatJSON(job.result) : "";
  elements.jobError.hidden = !job.error;
  elements.jobError.textContent = job.error ? formatJSON(job.error) : "";
  elements.outputEmpty.hidden = hasResult || Boolean(job.error);
}

function renderEvents(events) {
  elements.eventList.replaceChildren();
  elements.eventsEmpty.hidden = events.length > 0;
  elements.countEvents.textContent = String(events.length);

  let totalTokens = 0;
  for (const event of events) {
    if (event.type === "llm.usage" && event.data && typeof event.data.totalTokens === "number") {
      totalTokens += event.data.totalTokens;
    }
    const item = document.createElement("li");
    const heading = document.createElement("div");
    heading.className = "event-heading";
    const type = document.createElement("strong");
    type.textContent = String(event.type ?? "event").replaceAll("_", " ");
    const time = document.createElement("time");
    time.textContent = displayTime(event.at);
    if (event.at) time.dateTime = event.at;
    heading.append(type, time);
    item.append(heading);
    if (event.data !== undefined && event.data !== null) {
      const detail = document.createElement("pre");
      detail.textContent = formatJSON(event.data);
      item.append(detail);
    }
    elements.eventList.append(item);
  }
  elements.detailTokens.hidden = totalTokens === 0;
  elements.detailTokens.textContent = totalTokens > 0 ? `${totalTokens} tokens` : "";
}

function renderReceipts(receipts) {
  elements.receiptList.replaceChildren();
  elements.receiptsEmpty.hidden = receipts.length > 0;
  elements.countReceipts.textContent = String(receipts.length);
  for (const receipt of receipts) {
    const item = document.createElement("li");
    const title = document.createElement("div");
    title.className = "receipt-heading";
    const name = document.createElement("strong");
    const actionName = receipt.metadata?.action ?? receipt.actionId ?? receipt.id;
    name.textContent = `${actionName} · ${receipt.actionId}`;
    const badge = document.createElement("span");
    badge.className = statusClass(receipt.verificationStatus ?? receipt.status);
    badge.textContent = displayStatus(receipt.verificationStatus ?? receipt.status);
    title.append(name, badge);
    item.append(title);
    if (receipt.metadata?.reason) {
      const reason = document.createElement("p");
      reason.className = "receipt-reason";
      reason.textContent = String(receipt.metadata.reason);
      item.append(reason);
    }
    const body = document.createElement("pre");
    body.textContent = formatJSON(receipt);
    item.append(body);
    elements.receiptList.append(item);
  }
}

async function renderScreenshots(jobId, shots) {
  const nextKey = `${jobId}:${shots.map((shot) => shot.id).join(",")}`;
  if (nextKey === renderedShotsKey) return;
  renderedShotsKey = nextKey;
  clearBlobUrls();
  elements.screenshotGrid.replaceChildren();
  elements.screenshotsEmpty.hidden = shots.length > 0;
  elements.countScreenshots.textContent = String(shots.length);
  for (const shot of shots) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "shot-card";
    const img = document.createElement("img");
    img.alt = shot.label || "Browser viewport screenshot";
    const meta = document.createElement("span");
    meta.className = "shot-meta";
    const title = document.createElement("strong");
    title.textContent = shot.label || `Step ${shot.id}`;
    const sub = document.createElement("span");
    sub.textContent = `${shot.url} · ${Math.max(1, Math.round(shot.bytes / 1024))} KB`;
    meta.append(title, sub);
    card.append(img, meta);
    elements.screenshotGrid.append(card);

    try {
      const response = await fetch(
        `/api/v1/jobs/${encodeURIComponent(jobId)}/screenshots/${encodeURIComponent(String(shot.id))}`,
        { headers: authHeaders(), cache: "no-store" },
      );
      if (!response.ok) continue;
      const objectUrl = URL.createObjectURL(await response.blob());
      if (selectedId !== jobId) {
        URL.revokeObjectURL(objectUrl);
        return;
      }
      blobUrls.push(objectUrl);
      img.src = objectUrl;
      card.addEventListener("click", () => {
        elements.lightboxLabel.textContent = shot.label || "Screenshot";
        elements.lightboxMeta.textContent = `${shot.url} · ${displayTime(shot.at)}`;
        elements.lightboxImg.src = objectUrl;
        elements.lightbox.showModal();
      });
    } catch {
      // Ignore individual image fetch abort/errors on navigation.
    }
  }
}

function stopStream() {
  if (streamController) {
    streamController.abort();
    streamController = null;
  }
  streamJobId = null;
  elements.streamPill.hidden = true;
}

async function startStream(id) {
  if (streamJobId === id) return;
  stopStream();
  const controller = new AbortController();
  streamController = controller;
  streamJobId = id;
  elements.streamPill.hidden = false;
  try {
    const response = await fetch(`/api/v1/jobs/${encodeURIComponent(id)}/events`, {
      headers: authHeaders({ Accept: "text/event-stream" }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok || !response.body) {
      elements.streamPill.hidden = true;
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes("\n\n")) {
        buffer = buffer.slice(buffer.lastIndexOf("\n\n") + 2);
        await refreshSelected();
      }
    }
    if (!controller.signal.aborted) await refreshAll();
  } catch {
    // Fallback polling continues cleanly.
  } finally {
    if (streamController === controller) stopStream();
  }
}

async function refreshMeta() {
  const [caps, stats] = await Promise.all([
    request("/api/v1/capabilities"),
    request("/api/v1/stats"),
  ]);
  renderCapabilities(caps);
  renderStats(stats);
}

async function refreshJobs() {
  const params = new URLSearchParams({ limit: "60" });
  if (activeFilter !== "all") params.set("status", activeFilter);
  if (searchQuery) params.set("q", searchQuery);
  const { jobs } = await request(`/api/v1/jobs?${params.toString()}`);
  renderJobs(Array.isArray(jobs) ? jobs : []);
}

async function refreshSelected() {
  if (!selectedId) return;
  const id = selectedId;
  const base = `/api/v1/jobs/${encodeURIComponent(id)}`;
  const [detail, events, receipts, shots] = await Promise.all([
    request(base),
    request(`${base}/events`),
    request(`${base}/receipts`),
    request(`${base}/screenshots`),
  ]);
  if (selectedId !== id) return;
  renderJob(detail.job);
  renderEvents(Array.isArray(events.events) ? events.events : []);
  renderReceipts(Array.isArray(receipts.receipts) ? receipts.receipts : []);
  await renderScreenshots(id, Array.isArray(shots.screenshots) ? shots.screenshots : []);
  if (TERMINAL.has(detail.job.status)) {
    stopStream();
    await Promise.all([refreshJobs(), refreshMeta()]);
  } else {
    void startStream(id);
  }
}

async function refreshAll() {
  try {
    await Promise.all([refreshMeta(), refreshJobs()]);
    await refreshSelected();
    setMessage("");
    elements.connectionDot.classList.add("connected");
    elements.connectionLabel.textContent = "API connected";
  } catch (error) {
    setMessage(`Could not load jobs: ${errorText(error)}`, true);
  }
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    await refreshAll();
    scheduleRefresh();
  }, 5000);
}

async function selectJob(id) {
  selectedId = id;
  deleteArmedId = null;
  renderedShotsKey = "";
  stopStream();
  await refreshAll();
}

function selectTab(tab) {
  activeTab = tab;
  for (const name of TABS) {
    const selected = name === activeTab;
    const button = document.querySelector(`#tab-${name}`);
    const panel = document.querySelector(`#panel-${name}`);
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
    panel.hidden = !selected;
  }
}

elements.jobForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = safeHttpUrl(elements.targetUrl.value.trim());
  const instruction = elements.instruction.value.trim();
  if (!url || !instruction) {
    setMessage("Enter an HTTP or HTTPS URL and an instruction.", true);
    return;
  }
  let outputSchema;
  const rawSchema = elements.outputSchema.value.trim();
  if (rawSchema) {
    try {
      outputSchema = JSON.parse(rawSchema);
    } catch {
      setMessage("Output Schema must be valid JSON.", true);
      return;
    }
  }
  const idempotencyKey = elements.idempotencyKey.value.trim();
  const headers = idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {};
  elements.submitJob.disabled = true;
  setMessage("Submitting job…");
  try {
    const { job } = await request("/api/v1/jobs", {
      method: "POST",
      headers,
      body: JSON.stringify({
        instruction,
        url,
        ...(outputSchema ? { outputSchema } : {}),
      }),
    });
    selectedId = job.id;
    elements.instruction.value = "";
    elements.idempotencyKey.value = "";
    stopStream();
    await refreshAll();
    setMessage(`Job ${job.id} queued.`);
    selectTab("progress");
  } catch (error) {
    setMessage(`Could not submit job: ${errorText(error)}`, true);
  } finally {
    elements.submitJob.disabled = false;
  }
});

elements.cancelJob.addEventListener("click", async () => {
  if (!selectedId) return;
  elements.cancelJob.disabled = true;
  try {
    const { job } = await request(`/api/v1/jobs/${encodeURIComponent(selectedId)}/cancel`, {
      method: "POST",
    });
    renderJob(job);
    setMessage(`Cancellation requested for job ${job.id}.`);
    await refreshAll();
  } catch (error) {
    setMessage(`Could not cancel job: ${errorText(error)}`, true);
  }
});

elements.retryJob.addEventListener("click", async () => {
  if (!selectedId) return;
  elements.retryJob.disabled = true;
  try {
    const { job } = await request(`/api/v1/jobs/${encodeURIComponent(selectedId)}/retry`, {
      method: "POST",
    });
    selectedId = job.id;
    stopStream();
    await refreshAll();
    setMessage(`Re-run queued as job ${job.id}.`);
    selectTab("progress");
  } catch (error) {
    setMessage(`Could not re-run job: ${errorText(error)}`, true);
  } finally {
    elements.retryJob.disabled = false;
  }
});

elements.deleteJob.addEventListener("click", async () => {
  if (!selectedId) return;
  if (deleteArmedId !== selectedId) {
    deleteArmedId = selectedId;
    elements.deleteJob.textContent = "Confirm delete";
    clearTimeout(deleteArmTimer);
    deleteArmTimer = setTimeout(() => {
      deleteArmedId = null;
      elements.deleteJob.textContent = "Delete";
    }, 4000);
    return;
  }
  clearTimeout(deleteArmTimer);
  const id = selectedId;
  deleteArmedId = null;
  elements.deleteJob.disabled = true;
  try {
    await request(`/api/v1/jobs/${encodeURIComponent(id)}`, { method: "DELETE" });
    stopStream();
    clearBlobUrls();
    renderedShotsKey = "";
    selectedId = null;
    selectedJob = null;
    elements.inspectorContent.hidden = true;
    elements.inspectorEmpty.hidden = false;
    await refreshAll();
    setMessage(`Deleted job ${id}.`);
  } catch (error) {
    setMessage(`Could not delete job: ${errorText(error)}`, true);
  } finally {
    elements.deleteJob.disabled = false;
  }
});

elements.copyOutput.addEventListener("click", async () => {
  if (!selectedJob || selectedJob.result === undefined) return;
  try {
    await navigator.clipboard.writeText(formatJSON(selectedJob.result));
    setMessage("Copied JSON output to clipboard.");
  } catch {
    setMessage("Clipboard unavailable; select and copy the JSON directly.", true);
  }
});

elements.downloadOutput.addEventListener("click", () => {
  if (!selectedJob || selectedJob.result === undefined) return;
  const blob = new Blob([formatJSON(selectedJob.result)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `browseactra-${selectedJob.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

for (const chip of document.querySelectorAll("[data-preset]")) {
  chip.addEventListener("click", () => {
    elements.instruction.value = chip.dataset.preset ?? "";
    elements.instruction.focus();
  });
}

elements.fixturePreset.addEventListener("click", () => {
  if (elements.fixturePreset.dataset.url) {
    elements.targetUrl.value = elements.fixturePreset.dataset.url;
    if (!elements.instruction.value.trim()) elements.instruction.value = "Read the page title";
  }
});

for (const chip of document.querySelectorAll("[data-filter]")) {
  chip.addEventListener("click", async () => {
    activeFilter = chip.dataset.filter ?? "all";
    for (const button of document.querySelectorAll("[data-filter]")) {
      button.classList.toggle("active", button === chip);
    }
    await refreshJobs();
  });
}

elements.jobSearch.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    searchQuery = elements.jobSearch.value.trim();
    await refreshJobs();
  }, 220);
});

elements.refreshJobs.addEventListener("click", refreshAll);
elements.applyKey.addEventListener("click", async () => {
  elements.accessPanel.open = false;
  await refreshAll();
});
elements.apiKey.addEventListener("keydown", async (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    elements.accessPanel.open = false;
    await refreshAll();
  }
});

elements.lightboxClose.addEventListener("click", () => elements.lightbox.close());
elements.lightbox.addEventListener("click", (event) => {
  if (event.target === elements.lightbox) elements.lightbox.close();
});

for (const [index, name] of TABS.entries()) {
  const button = document.querySelector(`#tab-${name}`);
  button.addEventListener("click", () => selectTab(name));
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = TABS[(index + delta + TABS.length) % TABS.length];
    selectTab(next);
    document.querySelector(`#tab-${next}`).focus();
  });
}

async function checkConnection() {
  try {
    const response = await fetch("/health", { cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    elements.connectionDot.classList.add("connected");
    elements.connectionLabel.textContent = "API reachable";
  } catch {
    elements.connectionDot.classList.remove("connected");
    elements.connectionLabel.textContent = "API unavailable";
  }
}

await checkConnection();
await refreshAll();
scheduleRefresh();
