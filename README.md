# storyteller

**Script in, narrated manga film out.** An autonomous AI film director: you hand it a script, it analyses the story,
picks a manga look, casts and draws the characters, builds the world, storyboards the shots like a director
(establishing shots, inserts, flashbacks, silent beats), draws every panel with consistent characters,
narrates with one storyteller voice, and renders a finished film with camera moves, captions and music.

Everything AI runs on **one DeepInfra key**: LLM (directors), FLUX (images), FLUX Kontext (character-consistent panels), Kokoro (narrator).
Rendering is plain **ffmpeg**: no Remotion or browser needed.

```
script.txt ─▶ analyze ─▶ style ─▶ cast ─▶ world ─▶ storyboard ─▶ panels ─▶ narrate ─▶ timeline ─▶ render ─▶ film.mp4
```

## Install

```bash
npm i -g github:jonamvanuden/storyteller     # or: git clone … && npm i && npm run build && npm link
export DEEPINFRA_API_KEY=...
```

Needs Node ≥ 20 and `ffmpeg`/`ffprobe` on PATH (with libass for captions).

## Use

```bash
storyteller make story.txt                         # → projects/story/renders/film.mp4
storyteller make story.txt --style "black and white manga with red accents" --music score.mp3 --stepped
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
| cast | Casting director: one master portrait per recurring character | `characters/<id>/master.png`, `cast.json` |
| world | World builder: one background reference per location | `locations/<id>.png`, `world.json` |
| storyboard | Director: splits the script verbatim into shots and adds silent beats, shot types, camera, effects, transitions | `storyboard.json` |
| panels | Panel artist: stacks the characters' masters (plus the location) into a model sheet and draws the panel from it, so faces stay consistent | `shots/shot_NNN.png` |
| narrate | The single narrator (Kokoro TTS), one clip per shot | `audio/shot_NNN.wav`, `narration.json` |
| timeline | Film editor: timing from **real** audio durations | `timeline.json` |
| render | ffmpeg: camera moves, effects, captions, ducked music | `renders/film.mp4` |

Every stage writes to the project folder and is **skipped if its output exists**, so runs resume after a crash
and you can hand-edit any JSON (e.g. tweak `storyboard.json`) and re-run from that stage.

**Camera presets:** `static`, `slowPushIn`, `slowPullOut`, `panLeft/Right/Up/Down`, `impactZoom`, `shake`.
`--stepped` quantises motion to ~6 updates/s, giving a limited-animation manga feel instead of smooth video.
**Effects:** `grain`, `flash`, `shake`, `vignette`, `flashback`. **Transitions:** `cut`, `fade`.

## Models (override via flags or env)

| Env | Default |
|---|---|
| `STORYTELLER_LLM_MODEL` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` |
| `STORYTELLER_IMAGE_MODEL` | `black-forest-labs/FLUX-1-dev` |
| `STORYTELLER_EDIT_MODEL` | `black-forest-labs/FLUX.1-Kontext-dev` (empty = text-to-image only) |
| `STORYTELLER_TTS_MODEL` | `hexgrad/Kokoro-82M` |
| `STORYTELLER_VOICE` | `auto` (male `am_michael` / female `af_heart`, chosen from the story) |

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
