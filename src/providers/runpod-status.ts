/**
 * Asks RunPod what an endpoint's workers are doing, so a waiting film can say *why* it waits:
 * no GPU available, worker throttled (its host has no free GPU), starting, unhealthy, loading models.
 *
 * REST API v2: GET https://api.runpod.io/v2/serverless/{id}/workers  (scope serverless:read)
 *   → { summary: { running, idle, initializing, throttled, unhealthy, total }, workers: [{ status, gpuTypeId, dataCenterId }] }
 * The docs show "ep_…" ids, the console shows bare ids: both are tried, and whichever answers is remembered.
 * Without read access (401/403) or a known endpoint, this quietly returns null and the caller keeps its generic message.
 */
import type { FetchLike } from "./deepinfra.js";

export interface WorkerSummary {
  running: number;
  idle: number;
  initializing: number;
  throttled: number;
  unhealthy: number;
  total: number;
  /** GPU and datacenter of a placed worker, when RunPod says */
  gpu: string | null;
  dataCenter: string | null;
}

export type WaitState = "gpu" | "starting" | "loading" | "unhealthy";

/** https://9854g4mcbm142v.api.runpod.ai → 9854g4mcbm142v */
export function endpointIdFromUrl(url: string): string | null {
  return /^https?:\/\/([a-z0-9-]+)\.api\.runpod\.ai/i.exec(url)?.[1] ?? null;
}

export class RunPodStatus {
  private workingUrl: string | null = null;
  private off = false;

  constructor(
    private fetchImpl: FetchLike,
    private key: string,
    private endpointId: string,
    private apiBase = process.env.STORYTELLER_RUNPOD_API_URL ?? "https://api.runpod.io",
  ) {}

  private candidates() {
    const id = this.endpointId;
    const ids = id.startsWith("ep_") ? [id, id.slice(3)] : [id, `ep_${id}`];
    return ids.map((i) => `${this.apiBase.replace(/\/$/, "")}/v2/serverless/${i}/workers`);
  }

  /** Current worker counts, or null when RunPod's API can't tell us (no access, unknown id, network). */
  async summary(): Promise<WorkerSummary | null> {
    if (this.off || !this.key) return null;
    for (const url of this.workingUrl ? [this.workingUrl] : this.candidates()) {
      try {
        const res = await this.fetchImpl(url, { headers: { Authorization: `Bearer ${this.key}` }, signal: AbortSignal.timeout(10_000) });
        if (res.status === 401 || res.status === 403) {
          this.off = true; // key without serverless:read: stop asking
          return null;
        }
        if (!res.ok) continue; // 404: try the other id form
        const j = (await res.json()) as { summary?: Partial<WorkerSummary>; workers?: { status?: string; gpuTypeId?: string | null; dataCenterId?: string | null }[] };
        if (!j.summary) continue;
        this.workingUrl = url;
        const placed = (j.workers ?? []).find((w) => w.gpuTypeId);
        const n = (k: keyof WorkerSummary) => Number(j.summary?.[k] ?? 0) || 0;
        return {
          running: n("running"),
          idle: n("idle"),
          initializing: n("initializing"),
          throttled: n("throttled"),
          unhealthy: n("unhealthy"),
          total: n("total"),
          gpu: placed?.gpuTypeId ?? null,
          dataCenter: placed?.dataCenterId ?? null,
        };
      } catch {
        /* network trouble: try the next form, or give up for this round */
      }
    }
    if (!this.workingUrl) this.off = true; // neither id form exists: don't keep asking
    return null;
  }
}

/**
 * What to tell the person, from RunPod's worker counts plus our own /ping answer
 * (ping: "ready" 200 · "loading" 204 · "none" no answer / 5xx).
 */
export function describeWait(s: WorkerSummary | null, ping: "loading" | "none"): { state: WaitState; message: string } | null {
  if (!s) return null;
  const where = s.gpu ? ` (${s.gpu}${s.dataCenter ? `, ${s.dataCenter}` : ""})` : "";
  if (s.unhealthy > 0 && s.running + s.idle + s.initializing === 0)
    return { state: "unhealthy", message: `RunPod: the worker is unhealthy${where}. Check its logs on RunPod: models on the volume? Waiting may not fix this` };
  if (ping === "loading") return { state: "loading", message: `RunPod worker is up${where}: loading the models` };
  if (s.running + s.idle > 0) return { state: "starting", message: `RunPod worker is up${where}: starting the image server` };
  if (s.initializing > 0) return { state: "starting", message: `RunPod: worker starting${where} (pulling the image, booting)` };
  if (s.throttled > 0) return { state: "gpu", message: "RunPod: a worker is assigned, but its host has no free GPU (throttled)" };
  return { state: "gpu", message: "RunPod: no GPU available right now, waiting for one" };
}
