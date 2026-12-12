export interface StorytellerConfig {
  apiKey: string;
  baseUrl: string;
  /** Chat model for every director (OpenAI-compatible). */
  llmModel: string;
  /** Text-to-image model for master references and fallback panels. */
  imageModel: string;
  /** Reference-guided model (images/edits) for consistent story panels. Empty disables. */
  editModel: string;
  /** TTS model + voice for the single narrator. */
  ttsModel: string;
  /** Kokoro voice id (e.g. am_michael, af_heart, bm_george) or "auto" (picked from the story bible). */
  voice: string;
  speechSpeed: number;
  /** Output video. */
  width: number;
  height: number;
  fps: number;
  /** Image generation size (model native), scaled to width/height at render time. */
  imageSize: string;
  concurrency: number;
  /** "smooth" camera or "stepped" limited-animation manga feel. */
  motion: "smooth" | "stepped";
  captions: boolean;
  music: string | null;
  musicVolume: number;
  /** Optional style override, e.g. "black and white manga with red accents". */
  styleHint: string | null;
  /** Rough target film length in seconds, guides the storyboard. */
  targetSeconds: number | null;
}

export function loadConfig(overrides: Partial<StorytellerConfig> = {}): StorytellerConfig {
  const env = process.env;
  const vertical = (overrides.width ?? 1080) < (overrides.height ?? 1920);
  const cfg: StorytellerConfig = {
    apiKey: env.DEEPINFRA_API_KEY ?? env.DEEPINFRA_TOKEN ?? "",
    baseUrl: env.DEEPINFRA_BASE_URL ?? "https://api.deepinfra.com",
    llmModel: env.STORYTELLER_LLM_MODEL ?? "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    imageModel: env.STORYTELLER_IMAGE_MODEL ?? "black-forest-labs/FLUX-1-dev",
    editModel: env.STORYTELLER_EDIT_MODEL ?? "black-forest-labs/FLUX.1-Kontext-dev",
    ttsModel: env.STORYTELLER_TTS_MODEL ?? "hexgrad/Kokoro-82M",
    voice: env.STORYTELLER_VOICE ?? "auto",
    speechSpeed: Number(env.STORYTELLER_SPEECH_SPEED ?? 1),
    width: 1080,
    height: 1920,
    fps: 30,
    imageSize: vertical ? "768x1344" : "1344x768",
    concurrency: 3,
    motion: "smooth",
    captions: true,
    music: null,
    musicVolume: 0.35,
    styleHint: null,
    targetSeconds: null,
    ...stripUndefined(overrides),
  };
  if (overrides.width && overrides.height && !overrides.imageSize) {
    cfg.imageSize = cfg.width < cfg.height ? "768x1344" : cfg.width > cfg.height ? "1344x768" : "1024x1024";
  }
  return cfg;
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}
