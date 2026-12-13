import { z } from "zod";
import type { DeepInfra } from "../../providers/deepinfra.js";
import type { Idea } from "../store.js";

/** Proven short-form story genres; the 100 ideas are spread over them. */
export const GENRES = [
  "horror / ghost story",
  "psychological thriller",
  "true-crime style mystery",
  "family drama with a secret",
  "revenge / justice served",
  "relationship twist (cheating, betrayal, hidden life)",
  "workplace drama",
  "sci-fi what-if",
  "unexplained / creepy coincidence",
  "heartwarming twist",
] as const;

const SYSTEM = `You invent openings for narrated story Shorts (YouTube Shorts / TikTok, 20-60 seconds, illustrated).
The first line decides everything: if it doesn't stop the scroll in under two seconds, nobody hears the rest.

Each idea is a HOOK plus a PREMISE.
- hook: the first line the viewer hears and reads on the first image. Max 14 words. One of:
  a question the viewer must know the answer to ("Why did my dead brother just text me 'don't open the door'?"),
  a shocking statement ("I married a man who doesn't exist."), or a story beginning that opens a loop
  ("At 3:07 every night, my daughter's baby monitor whispers my name.").
  Concrete and specific (a number, a time, an object, a person), first person or direct, no clickbait words
  like "you won't believe", no hashtags, no emojis.
- premise: one or two sentences: what really happens and the twist or payoff that pays the hook off,
  small enough to tell in 60 seconds with at most 2-3 characters and 1-2 places.
Every idea must be different (no two with the same twist or object).

JSON shape: {"ideas":[{"hook":string,"premise":string}]}`;

const Schema = z.object({ ideas: z.array(z.object({ hook: z.string().min(5), premise: z.string().min(10) })).min(1) });

export interface IdeaOptions {
  count: number;
  genres?: readonly string[];
  /** Ideas per LLM call. */
  perCall?: number;
  concurrency?: number;
}

/** Brainstorm `count` hooks, spread over the genres, deduplicated. */
export async function brainstormIdeas(di: DeepInfra, opts: IdeaOptions, log: (m: string) => void = () => {}): Promise<Idea[]> {
  const genres = opts.genres?.length ? opts.genres : GENRES;
  const perCall = opts.perCall ?? 10;
  // how many per genre: as even as possible
  const want = genres.map((g, i) => ({ genre: g, n: Math.floor(opts.count / genres.length) + (i < opts.count % genres.length ? 1 : 0) })).filter((x) => x.n > 0);
  const jobs: { genre: string; n: number }[] = [];
  for (const w of want) for (let left = w.n; left > 0; left -= perCall) jobs.push({ genre: w.genre, n: Math.min(perCall, left) });

  const out: { genre: string; hook: string; premise: string }[] = [];
  const seen = new Set<string>();
  const key = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++]!;
      try {
        const { ideas } = await di.chatJSON(SYSTEM, `GENRE: ${job.genre}\nWrite ${job.n} ideas.`, Schema, { temperature: 1, label: `ideas · ${job.genre}` });
        let added = 0;
        for (const i of ideas) {
          if (added >= job.n || seen.has(key(i.hook))) continue;
          seen.add(key(i.hook));
          out.push({ genre: job.genre, hook: i.hook.trim(), premise: i.premise.trim() });
          added++;
        }
        log(`  💡 ${job.genre}: ${added} ideas`);
      } catch (e) {
        log(`  ⚠ ${job.genre}: no ideas (${(e as Error).message.slice(0, 120)})`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, jobs.length) }, worker));
  // keep the genre order, numbered
  const order = new Map(genres.map((g, i) => [g, i]));
  out.sort((a, b) => (order.get(a.genre) ?? 0) - (order.get(b.genre) ?? 0));
  return out.slice(0, opts.count).map((i, n) => ({ id: `i${String(n + 1).padStart(3, "0")}`, ...i, picked: false }));
}
