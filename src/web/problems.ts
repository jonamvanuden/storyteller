/**
 * Turns a failed run's error into something a person can act on: what happened, what to do, and which
 * buttons help. The studio shows it in the status card.
 */
export type ProblemAction = "continue" | "keep-waiting" | "use-deepinfra";

export interface Problem {
  kind: "no-gpu" | "runpod-down" | "runpod-key" | "ffmpeg" | "deepinfra-key" | "deepinfra-credit" | "deepinfra" | "stopped" | "other";
  title: string;
  hint: string;
  actions: ProblemAction[];
}

export function explainProblem(message: string, opts: { imageProvider?: string } = {}): Problem {
  const m = message || "";
  const runpod = opts.imageProvider === "local";
  if (/stopped by you/.test(m)) {
    return { kind: "stopped", title: "Stopped by you", hint: "Everything finished so far is saved. Continue picks up where it stopped.", actions: ["continue"] };
  }
  if (/image server not ready after/.test(m) && /worker unhealthy/.test(m)) {
    return {
      kind: "no-gpu",
      title: "The RunPod worker is unhealthy",
      hint: "RunPod started a worker but it keeps failing its health check: open the endpoint's worker log on RunPod (models on the attached volume? right file names?). Fix that, then continue, or finish this film on DeepInfra.",
      actions: ["use-deepinfra", "continue"],
    };
  }
  if (/image server not ready after/.test(m) && /throttled/.test(m)) {
    return {
      kind: "no-gpu",
      title: "RunPod has no free GPU for your worker",
      hint: "A worker was assigned, but its host's GPUs stayed busy (throttled). Keep waiting, finish this film on DeepInfra, or add more GPU types to the endpoint (24 GB cards like the 4090 work).",
      actions: ["keep-waiting", "use-deepinfra", "continue"],
    };
  }
  if (/image server not ready after/.test(m)) {
    const loading = /worker still loading/.test(m);
    return {
      kind: "no-gpu",
      title: loading ? "The RunPod worker never finished loading" : "No GPU became free on RunPod",
      hint: loading
        ? "A worker started but didn't get ready in time: check the worker log on RunPod (models on the volume?). You can keep waiting, or finish this film on DeepInfra."
        : "None of the GPUs picked for the endpoint was free in your volume's datacenter. Keep waiting, finish this film on DeepInfra, or add more GPU types to the endpoint (24 GB cards like the 4090 work).",
      actions: ["keep-waiting", "use-deepinfra", "continue"],
    };
  }
  if (/refused the key|STORYTELLER_IMAGE_KEY/.test(m)) {
    return { kind: "runpod-key", title: "RunPod refused the API key", hint: "Check STORYTELLER_IMAGE_KEY in .env (a RunPod API key with access to this endpoint), restart the studio, then continue.", actions: ["continue", "use-deepinfra"] };
  }
  if (/spawn (ffmpeg|ffprobe) ENOENT/.test(m)) {
    return {
      kind: "ffmpeg",
      title: "ffmpeg isn't installed",
      hint: "Storyteller needs ffmpeg and ffprobe. On a Mac: brew install ffmpeg-full, then restart the studio and continue. Panels drawn without it have no references: redo from panels.",
      actions: ["continue"],
    };
  }
  if (/Local image server|TimeoutError|aborted|The operation was aborted/i.test(m) && (runpod || /Local image server/.test(m))) {
    return {
      kind: "runpod-down",
      title: "RunPod stopped answering",
      hint: "The image worker timed out or failed (it may have been moved or restarted). Continue retries; finished images are kept.",
      actions: ["continue", "use-deepinfra"],
    };
  }
  if (/Missing DeepInfra key|DEEPINFRA_API_KEY/.test(m) || (/DeepInfra/.test(m) && /HTTP 401/.test(m))) {
    return { kind: "deepinfra-key", title: "DeepInfra key missing or wrong", hint: "Put DEEPINFRA_API_KEY in .env, restart the studio, then continue.", actions: ["continue"] };
  }
  if (/DeepInfra/.test(m) && /HTTP 402|insufficient|balance|payment/i.test(m)) {
    return { kind: "deepinfra-credit", title: "DeepInfra is out of credit", hint: "Top up your DeepInfra balance, then continue. Finished work is kept.", actions: ["continue"] };
  }
  if (/DeepInfra/.test(m) && /HTTP (429|5\d\d)/.test(m)) {
    return { kind: "deepinfra", title: "DeepInfra is busy or having trouble", hint: "This is usually temporary. Wait a minute and continue; finished work is kept.", actions: ["continue"] };
  }
  return { kind: "other", title: "The run stopped with an error", hint: "Everything finished before the error is saved. Continue to try again; the full message is in the log.", actions: ["continue"] };
}
