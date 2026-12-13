> **Branch `storyteller-short`:** 20–60 second films only. Scripts longer than 60 s of narration (2.6 words/s at
> speed 1, scaled by the narration speed) are refused, in the studio while you type and in the pipeline before anything
> is drawn.
>
> Images come from **FLUX.2 Klein 4B on your own PC** by default: run the `serverless_klein4b` worker's `server.py`
> locally (same `/v1/images` API) and storyteller talks to `http://127.0.0.1:8000`, or set `STORYTELLER_IMAGE_URL`.
> Untick "Draw images with Klein 4B on my PC" (or `STORYTELLER_IMAGE_PROVIDER=deepinfra`) to draw on DeepInfra. Story,
> art check, narrator and music stay on DeepInfra.

# storyteller

**Script in, narrated manga film out.** An autonomous AI film director: you hand it a script, it analyses the story,
picks a manga look, casts and draws the characters, builds the world, storyboards the shots like a director
(establishing shots, inserts, flashbacks, silent beats), draws every panel with consistent characters,
narrates with one storyteller voice, and renders a finished film with camera moves, captions and music.

Everything AI runs on **one DeepInfra key**: LLM (directors), FLUX (images), FLUX Kontext (character-consistent panels), Kokoro (narrator), ACE-Step (background score).
Rendering is **Remotion** (React in headless Chrome) for dynamic manga motion: spring-eased camera,
speed lines, halftone, grain, rain/dust, impact flashes, slash/whip/zoom transitions, a title stamp and
narration boxes that reveal word by word. **ffmpeg** is the fast fallback (`--engine ffmpeg`).
On first render Remotion downloads its own headless Chrome (one time, about 100 MB).
Remotion has its own license: free for individuals and companies of up to 3 people.

```
script.txt ─▶ analyze ─▶ style ─▶ storyboard ─▶ cast ─▶ world ─▶ panels ─▶ narrate ─▶ timeline ─▶ music ─▶ render ─▶ film.mp4
```

## Install

```bash
git clone https://github.com/jonamvanuden/storyteller.git
cd storyteller
npm install && npm run build && npm link
copy .env.example .env        # macOS/Linux: cp .env.example .env — then put your DEEPINFRA_API_KEY in it
```

Needs Node ≥ 20 and `ffmpeg`/`ffprobe` on PATH (with libass for captions).
The key is read from the shell environment or from a `.env` file in the folder you run it from
(falling back to the package folder). Shell variables override the file.

## Web studio

```bash
storyteller studio            # opens http://127.0.0.1:4321
```

- **New film:** paste a script, pick the look, voice, format and motion, then hit *Create & direct*.
- Live pipeline progress and log while the AI directs.
- **Storyboard:** every panel with its narration and drawing prompt. Edit either one and hit *Save & redraw* to regenerate just that shot (and re-narrate it if the text changed), then re-edit and re-render.
- **Cast & World:** character master portraits, locations, art direction and story bible.
- **Film:** the finished video, with a download link, plus the score (prompt, player, *New score*). You can re-run from any stage or re-render only.
- **Music:** AI score (with an optional style hint), upload your own track, or none, plus a volume slider. Redrawing shots keeps the score; only story or storyboard changes re-score.

- **Status card:** always says where a film is: running (step, *panels 12/18*, timer, ⏳ GPU wait), stopped with a problem
  (what happened in plain words, what is saved, and the buttons that fix it, e.g. *Keep waiting for a GPU* or
  *Finish this film on DeepInfra*), stopped by you, paused, or ready.
- **Controls:** *Continue* (picks up where it stopped, reusing everything finished), *Redo from <step>* (shows what it
  keeps and what it redoes before you confirm), *Rebuild video only* (free, no AI calls), and *■ Stop* while running
  (finishes the call in flight, keeps everything).
- **🔔** in the header: a sound, plus a browser notification when the tab is in the background, when a film finishes or stops.

Options: `--port`, `--host` (default 127.0.0.1), `--projects <dir>`, `--no-open`, or `STORYTELLER_PORT/HOST/PROJECTS` in `.env`.

## CLI

```bash
storyteller make story.txt                         # → projects/story/renders/film.mp4
storyteller make story.txt --style "black and white manga with red accents" --music-hint "taiko drums, dark synths" --stepped
storyteller make story.txt --music my-track.mp3      # your own track instead of the AI score (--no-music for none)
storyteller run projects/story --from music         # new AI score, re-render
storyteller shot projects/story 7                  # don't like shot 7? redraw just that one
storyteller shot projects/story 7 --voice-too      # …and re-narrate it
storyteller run projects/story --from storyboard   # re-direct from the storyboard onward
storyteller render projects/story                  # re-render only (no API calls)
storyteller status projects/story
```

Options: `--landscape`/`--square` (default vertical 1080×1920), `--seconds 60` (target length), `--voice af_heart`,
`--speed 1.1`, `--no-captions`, `--music-volume 0.3`, `--concurrency 4`,
`--llm`, `--image-model`, `--edit-model <model|none>`, `--tts`.

## The production

| Stage | Role | Output |
|---|---|---|
| analyze | Story analyst: plot, themes, invented visual identities, locations, emotional arc | `story-bible.json` |
| style | Art director: the manga look (monochrome / one accent / color, line work, screentones) | `style.json` |
| cast | Casting director: one master portrait per recurring character, drawn clean and unhurt (unless the character's own look has wounds). Presences with no fixed look (a silhouette, a shadow, an unseen voice) are not cast; panels draw them from the script. With the art check on, each portrait is checked (one person, no comic page, no speech bubbles, right style) and redrawn like a panel, since every panel is drawn from it | `characters/<id>/master.png`, `characters/<id>/.qa/`, `cast.json` |
| world | World builder: one background reference per location, checked the same way (one empty place, no people, no comic page) | `locations/<id>.png`, `locations/.qa/`, `world.json` |
| storyboard | Director: splits the script verbatim into shots within a **shot budget** from the pacing (slow ≈ 7 s, normal ≈ 4.5 s, fast ≈ 2.8 s per shot; `--max-shots` caps it, enforced by merging). Every shot gets an **open/close loop role**: the hook grabs in 2 s, middle shots reveal one thing and plant the next question by hiding faces or cropping, and the last shot is a cliffhanger. Plus shot types, camera, effects, transitions. **Long scripts** (over ~40 shots, about 3 min) are directed in two passes: one film plan for the whole script (beat, mood, shot share, which questions each sequence plants and pays off), then each ~300-word section is storyboarded in order with the plan and the previous shots, so 10+ minute films work | `storyboard.json` |
| panels | Panel artist: draws each panel from the characters' masters plus the location, so faces stay consistent. On RunPod / a local Klein server they go as separate reference images (up to 4: three characters and the location, named "image 1", "image 2", … in the prompt); on DeepInfra they are stacked into one model sheet. **Continuity supervisor:** a vision model (Qwen3-VL) checks each panel against the references for style mismatch, multi-panel pages, wrong or duplicated characters and photorealism. If a panel fails, the reviewer's fix goes into the prompt and it's redrawn with a better strategy (single reference, or style reference), up to 2 times; the best attempt is kept | `shots/shot_NNN.png`, `shots/.qa/` |
| narrate | The single narrator (Kokoro TTS), one clip per shot | `audio/shot_NNN.wav`, `narration.json` |
| timeline | Film editor: timing from **real** audio durations, plus an editing pass that guarantees motion (no static narrated shots, no repeated camera), varies transitions, and adds manga texture, story atmosphere (rain/dust), flashback and shock treatment | `timeline.json` |
| music | Music director writes an instrumental score brief from the story's arc → ACE-Step generates it. **Long films** (over ~4 min, the longest piece ACE-Step makes) are scored in **acts** of up to ~4 min (a 12-minute film gets 3–4): one brief per act with the same instruments and palette, act changes on shot cuts, crossfaded into one track (`audio/score/act_N.*` → `audio/music.wav`). Or uses your own track, or none | `music.json`, `audio/music.*` |
| render | ffmpeg: camera moves, effects, captions, music ducked under the narrator (sidechain) | `renders/film.mp4` |

Every stage writes to the project folder and is **skipped if its output exists**, so runs resume after a crash
and you can hand-edit any JSON (e.g. tweak `storyboard.json`) and re-run from that stage.

The storyboard runs before cast and world because it only needs the story bible and the style, so every image step
(cast, world, panels) runs back to back. With RunPod images the GPU worker isn't left idling (and billing) while the
LLM writes the storyboard. Re-running a stage removes only what is built from it: `--from storyboard` keeps the
character portraits and backgrounds, `--from cast` keeps the storyboard, narration and score, and `--from narrate`
keeps the score.

**Camera:** `drift`, `slowPushIn`, `slowPullOut`, `panLeft/Right/Up/Down`, `impactZoom`, `crashZoom`, `dutchTilt`, `shake`, `static`.
**Effects:** `speedLines`, `actionLines`, `halftone`, `grain`, `vignette`, `rain`, `dust`, `glitch`, `flash`, `shake`, `flashback`.
**Transitions:** `cut` (with punch-in), `flash`, `slash`, `whip`, `zoom`, `wipe`, `fade`.
Camera and FX changes are free to re-apply: `storyteller run <project> --from timeline` (no API calls except a missing music step).

## Music library

An AI score costs about $0.10 per short film (ACE-Step bills per second of music). Build a library of labelled tracks once,
and every film picks the best fit instead: one cheap LLM call, no new score.

```bash
storyteller music add "dark horror drone" --hint "slow, eerie, distant piano, low strings"   # ACE-Step makes it (~3 min, ~$0.18)
storyteller music add "tense chase" --hint "driving percussion, 120 bpm" --tags action,chase --seconds 120
storyteller music import ~/Music/rain-loop.mp3 --tags rain,calm,melancholic                    # your own audio
storyteller music list
storyteller music label dark-horror-drone --tags horror,night,dread                             # fix the labels
storyteller music remove tense-chase
```

- `add` turns your label and hint into an ACE-Step prompt plus 5–10 tags (genre, mood, energy, scene). Add your own with `--tags`/`--mood`, or pass the exact `--prompt`.
- **Use it:** "From my music library" under Music in the studio, `--library-music` on the CLI, or `STORYTELLER_MUSIC_MODE=library` in `.env` to make it the default.
  The music supervisor (LLM) picks by genre, emotional arc and shot moods, falling back to matching labels; the track is copied into the film and loops under it.
- **It grows by itself:** every new AI score (from films in AI-score mode, or library films while the library is empty) is saved there with its labels. Turn that off with `STORYTELLER_SAVE_SCORES=0`.
- It lives in `./music-library` (where you run storyteller), or `STORYTELLER_MUSIC_LIBRARY`.

## Art styles

`--art-style` (studio: **Art style**) picks the look. Each style changes the art direction, every image prompt, what the art check accepts, the texture the editor adds, and the caption and title look in the render:

| Style | Look | Texture and captions |
|---|---|---|
| `manga` (default) | ink lines, screentones, B/W or one accent colour | halftone, grain, manga boxes |
| `stick` | stick figures, thick black lines on white | paper texture, hand-drawn "line boil", clean boxes |
| `comic` | Western comic, bold outlines, flat colours | halftone dots, yellow all-caps narration boxes |
| `anime` | full-colour cel-shaded TV anime | subtle grain, soft dark rounded captions |
| `storybook` | watercolour children's book | warm paper, serif italic captions |
| `noir` | stark B/W graphic novel, heavy shadows | heavy grain, typewriter captions |
| `pixel` | 16-bit pixel art | crisp pixels, stepped camera, pixel-font boxes |
| `custom` | your description in `--style "…"` | neutral |

## Logging

Every run prints a header (style, quality, models), then for each step what it's doing, every AI call (model, size or tokens, seconds, and any cost DeepInfra reports), step summaries (cast, the full storyboard with loop roles, the timeline with camera, transitions and effects per shot), art-check verdicts and redraw reasons, step timings, and a final 📊 summary of calls and time.

## Retention format

- **Loop roles on every shot** (hook, open, close + open, close, cliffhanger) drive both the drawing (what's hidden, what's revealed) and the editing: hooks crash-zoom in, reveals pull back, big payoffs flash-cut, and the cliffhanger creeps in and holds.
- **`--rewrite`** (studio: *Rewrite script as hook / open loops*) has a script doctor rewrite any plain script into that format first: a cold-open hook, chained open loops, and a cliffhanger. The original is kept in `script.original.txt` and restored when you switch it off.

## Quality presets

`--quality low|medium|high` (or the **Quality** switch in the studio, or `STORYTELLER_QUALITY` in `.env`) picks the model set:

The studio has no quality choice: every studio film uses the **High** set below. The presets stay available on the CLI
(`--quality`).

| | Low: drafts | Medium: default | High: best consistency |
|---|---|---|---|
| Director (LLM) | Llama-3.3-70B-Turbo | Qwen3-235B-A22B-Instruct-2507 | DeepSeek-V3.1 |
| Images | FLUX-1-schnell | FLUX-1-dev | FLUX-2-klein-4b |
| Character panels | FLUX.1-Kontext-dev | FLUX.1-Kontext-dev | FLUX-2-klein-4b, Kontext fallback |
| Art check (QA) | off | Qwen3-VL-30B, 1 redraw | Qwen3-VL-235B, 3 redraws |
| Rough cost | $0.10–0.20 / min | $0.30–0.50 / min | $0.40–0.70 / min |

Narrator (Kokoro) and music (ACE-Step) are the same in every preset. Any single model can still be overridden.
When the same problem comes back 3 times in a row, the art check stops redrawing and keeps the best attempt. With RunPod (local) images, it gets up to 7 redraws per panel (`STORYTELLER_QA_RETRIES` overrides); if a run
falls back to DeepInfra it drops back to the preset's count, since those images are paid per image.

## Models (override via flags or env)

| Env | Default |
|---|---|
| `STORYTELLER_LLM_MODEL` | from the quality preset |
| `STORYTELLER_IMAGE_MODEL` | from the quality preset |
| `STORYTELLER_EDIT_MODEL` | from the quality preset (empty = text-to-image only) |
| `STORYTELLER_TTS_MODEL` | `hexgrad/Kokoro-82M` |
| `STORYTELLER_MUSIC_MODEL` | `ACE-Step/acestep-v15-xl-sft` |
| `STORYTELLER_QA_MODEL` | from the quality preset (`STORYTELLER_QA=0` or `--no-qa` to disable) |
| `STORYTELLER_VOICE` | `auto` (male `am_michael` / female `af_heart`, chosen from the story) |

### Local images

Run the image model on your own GPU (e.g. FLUX.2 Klein 4B) and keep everything else on DeepInfra:

```bash
STORYTELLER_IMAGE_PROVIDER=local STORYTELLER_IMAGE_URL=http://127.0.0.1:8000 storyteller make script.txt
# or
storyteller make script.txt --image-url http://127.0.0.1:8000
```

The server must speak the OpenAI images API: `POST /v1/images/generations` (JSON: `model, prompt, size, n, response_format`)
and `POST /v1/images/edits` (multipart with an `image` reference) for character-consistent panels, answering with
`data[0].b64_json` or `data[0].url`. One model (`STORYTELLER_LOCAL_IMAGE_MODEL`, default `flux2-klein-4b`) does both.
Image calls are queued one at a time (`STORYTELLER_IMAGE_CONCURRENCY=1`) so a single GPU isn't flooded; the rest of
the pipeline still runs in parallel. Set `STORYTELLER_EDIT_FALLBACK_MODEL` to let a failed local edit retry on DeepInfra.

**RunPod:** the [serverless_klein4b](https://github.com/jonamvanuden/serverless_klein4b) worker speaks this API, so a RunPod
endpoint works as the image server: put `STORYTELLER_IMAGE_URL=https://<ENDPOINT_ID>.api.runpod.ai` and
`STORYTELLER_IMAGE_KEY=<RunPod API key>` in `.env`. In the studio, **Use RunPod image gen** (under *Look & quality*) then
switches it per film; it starts ticked whenever a URL is set (set `STORYTELLER_IMAGE_PROVIDER=deepinfra` to
start unticked), and is greyed out until a URL is set. The CLI follows the same default.
The URL and key only apply to films that use local/RunPod images, so DeepInfra films stay on DeepInfra.

**The first shot** is the thumbnail and decides whether anyone stays. The storyboard director must build it around the
story's premise (its central object or situation) and one burning question, and writes a 2–6 word `hookText` for it.
The renderer shows the title and that hook question from frame 0 for the whole first shot (Title + hook question
toggle), plus the first narration line whole instead of word by word. The art check judges shot 1 harder (premise clear?
a real question? readable at thumbnail size?, else `weak_hook`) and gives it 3 extra redraws.

**Keeping the GPU busy:** on RunPod, every drawing of a stage (all portraits and backgrounds together, then all
panels) goes into one queue at once. The GPU draws the next image while earlier ones are in the art check, so it never
sits idle waiting for a review. Only at the end of a stage, when everything left is waiting for a review that may still
ask for a redraw, does a tiny 1-step 256 px image go out every `STORYTELLER_KEEP_WARM_S` (3) seconds so RunPod doesn't
shut the worker down in between (`0` turns this off), for at most `STORYTELLER_KEEP_WARM_MAX_S` (120) seconds after the
last real image, so a review that hangs doesn't keep a paid GPU alive. Art checks run 4 at a time (`STORYTELLER_VISION_CONCURRENCY`).

**Time limits:** every DeepInfra call is cut off and retried when it hangs: an art check after `STORYTELLER_VISION_TIMEOUT_S`
(90, one retry), story/storyboard calls after `STORYTELLER_LLM_TIMEOUT_S` (300), voice after 2 min, images after 3 min, music
after 10 min. If the art-check model (Qwen3-VL-235B on high) fails, the check switches to `STORYTELLER_QA_FALLBACK_MODEL`
(Qwen3-VL-30B) for the next 5 minutes, then tries the big one again.

**Waiting for the GPU:** before drawing, storyteller checks the server's `/ping` (200 ready, 204 loading, no answer =
no worker yet). While it waits, the log says so every 30 s and the studio shows a live badge, e.g.
*⏳ Waiting for a GPU worker on RunPod (none free yet) · 2:15*, then *RunPod worker starting: loading the models*.
On a RunPod endpoint it also asks RunPod's API (`GET /v2/serverless/<id>/workers`) why: *RunPod: no GPU available right
now*, *a worker is assigned, but its host has no free GPU (throttled)*, *worker starting (RTX 4090, EU-RO-1)*, *loading the
models*, or *the worker is unhealthy* (check its logs). That needs a RunPod key with `serverless:read` (a Read/Write key has
it); without it you get the plain messages. The endpoint id comes from the URL (`STORYTELLER_RUNPOD_ENDPOINT_ID` to override).
It waits up to `STORYTELLER_IMAGE_WAIT_MINUTES` (60), then stops with a clear error so you can resume later. Or let it
fall back: with *If no RunPod GPU comes free after N min* (studio) / `STORYTELLER_IMAGE_FALLBACK_MINUTES`, a run that finds
no GPU worker in time finishes its images on DeepInfra (`STORYTELLER_FALLBACK_IMAGE_MODEL`, default FLUX.2 Klein 4B);
the film itself stays set to RunPod. A single
image request that hangs is cut off after `STORYTELLER_IMAGE_TIMEOUT_S` (120; a warm worker answers in 1–3 s), the
server is checked again via `/ping`, and the request is retried (3 tries in all). Servers without `/ping` are used directly.

If a reference-guided edit fails (e.g. the model doesn't support `images/edits`), that panel falls back to
text-to-image with the character's written description, and a warning is logged.

## Library

```ts
import { Production } from "@jonamvanuden/storyteller";

const prod = await Production.create("projects/last-employee", script, { styleHint: "noir manga" });
const film = await prod.run();          // full pipeline
await prod.regenerateShot("shot_014");  // fix one shot
```

## Develop

```bash
npm i && npm run build && npm test     # tests use a fake DeepInfra and render a real mp4
```

## Roadmap

V1 (this): script → bible → style → characters → storyboard → consistent panels → narrator → camera/captions/music → mp4.
Next: music director (mood-tagged library + cue timeline), sound design layers, multi-view character sheets,
parallax layers, continuity QA pass (vision model rejects off-model panels), selective image-to-video for key shots.

## Style presets (storyteller-short)

The **🎨 Styles** page fixes a look for good. Describe the look, storyteller draws 6 samples on your image server, you pick the 3 that are exactly right and approve them. Those 3 images are frozen. Every film made in that preset (pick it under *Look → Style preset*) draws every portrait, background and panel from the 3 images, plus the character or the location as the 4th reference (the location for wide and establishing shots). The art check compares each panel against the style images. Presets live in `style-presets/` (`STORYTELLER_STYLE_PRESETS`), and each film keeps its own copy in `style-refs/`.

## Batch: many shorts in one go (storyteller-short)

Open **📦 Batch** in the studio (or use `storyteller batch new "<name>" --size 40`). Step one is the batch size (1–300, default 100): storyteller brainstorms that many hooks (questions, statements and story openings, spread across proven genres), and you tick the ones you like. After that it runs without stopping for your approval:

| phase | what | uses |
|---|---|---|
| script | idea → 20–60 s narration, hook as line 1 (retries until it fits) | LLM |
| story | story bible + the batch's style preset | LLM |
| storyboard | storyboards with the hook rules for shot 1 | LLM |
| cast | portraits + backgrounds from the 3 style images | GPU |
| opener | **3 candidate first screens per short, the art check keeps the best** | GPU + vision |
| panels | every other panel + art check | GPU + vision |
| narrate | every voice | TTS |
| music | every score | music |
| render | the normal timeline + Remotion render, unchanged | CPU |

Each phase finishes for every short before the next one starts, so the image model, voice and music model each run in one block. One GPU queue is shared by the whole batch. A short that fails a phase drops out and the others carry on. Stop at any time: running the batch again continues where it stopped. Each short is a normal project folder (`batches/<batch>/shorts/<short>/`) that the studio can open for a fix.

**Modular:** every phase is a small module with the same shape (`src/batch/types.ts`: `id`, `resource`, `concurrency`, `done()`, `run()`), listed in order in `src/batch/phases/index.ts`. To skip or tune a phase for one batch, edit `batch.json → phases.<id>` (`skip`, `concurrency`, `options`, e.g. `opener.options.candidates`, `script.options.seconds`).
