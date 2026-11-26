// The voice experiment, server side: short-lived transcription keys, and Jev (TypeSafe's typed-decision model)
// turning each thing said into decisions. Jev never writes text: it picks an item, a tier, or yes/no with a
// probability, and the page decides what to do with those (public/voice-engine.js).
//
// Each sentence goes out as parallel requests: one over titles and text, and, when the grade has pictures, one
// or more with the pictures themselves, so "the one with the orange sun" finds an untitled logo.
import { randomUUID } from "node:crypto";
import { httpError } from "./store.js";
import { TIERS } from "../public/shared.js";
import { mentionedItems, shortlist } from "../public/voice-engine.js";

const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const OPENAI_URL = "https://api.openai.com/v1/realtime/client_secrets";
const MAX_OPTIONS = 120; // keeps the item question well inside Jev's 32k tokens
const IMAGES_PER_REQUEST = 16;
const MAX_IMAGE_REQUESTS = 4;
export const THUMB_BYTES = 150_000;
const THUMB_CACHE_BYTES = 64 * 1024 * 1024;

const THIS_ONE = "on_screen";
const NONE = "none";
const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

const ITEM_QUESTION =
  "Which one item is the speaker giving their opinion of, or asking to see, in `just_said`? Match by title, number, or what the item says or shows. " +
  "In a comparison, choose the item being judged, not the one it is compared with. " +
  "Words like this, it, that one, or an opinion that names nothing, mean `on_screen`. `said_before` is only background.";
const NONE_MEANS = "No item: small talk, thinking aloud about something else, or it can't be told which item is meant";
const TIER_OPTIONS = {
  ...Object.fromEntries(TIERS.map((t) => [t.id, `${t.id} tier, ${t.meaning} Also when the speaker says the letter ${t.id}.`])),
  [NONE]: "No overall verdict: a question, a request to see something, a plain description, a point about one detail, or still undecided",
};

// One text request: every question that needs only words.
export function textRequest({ items, said, before, onScreen, description, model }) {
  const current = items.find((it) => it.id === onScreen);
  const pool = shortlist(items, `${said} ${before.join(" ")}`, MAX_OPTIONS, onScreen);
  const options = {};
  if (current) options[THIS_ONE] = `The item on screen now (${clip(current.title, 100)}), including when it is only called this, it or that one`;
  for (const it of pool) if (it.id !== onScreen) options[`item_${it.n}`] = { title: clip(it.title, 120), number: it.n, content: clip(it.snippet, 220) };
  options[NONE] = NONE_MEANS;
  const questions = {
    item: { type: "choice", instructions: ITEM_QUESTION, criteria: options },
    tier: {
      type: "choice",
      instructions: "What overall grade does the speaker give the item in `just_said`? Go by how strongly they feel, or the letter they say. Judge only their own verdict in `just_said`.",
      criteria: TIER_OPTIONS,
    },
    verdict: {
      type: "noul",
      instructions: "In `just_said`, does the speaker give their own overall verdict on an item, by a tier letter or by saying how good or bad it is?",
      criteria: { true: "They say how good or bad the item is overall, or name its tier", false: "They only ask to see it, describe it, remark on one detail, ask a question, quote someone else, or say they haven't decided" },
    },
    comment: {
      type: "noul",
      instructions: "Is `just_said` feedback worth writing down as a note on the item?",
      criteria: {
        true: "It gives a reason, an observation about something specific in the item, or a suggestion to change it",
        false: "It is only a grade, general praise or dislike with no reason, words that only identify which item is meant (the green one with the star), a request to show something, a command, filler, or small talk",
      },
    },
    command: {
      type: "choice",
      instructions: "Is the speaker telling the grading app to do one of these in `just_said`?",
      criteria: {
        next: "Go to the next item",
        previous: "Go back to the previous item",
        undo: "Undo, take back or delete the last thing the app did",
        close: "Close the open item and show the whole board",
        [NONE]: "No command to the app. Naming an item, grading and giving opinions are not commands",
      },
    },
  };
  // "A is an S but B is an F": with two or more items named, ask for each one's grade separately.
  const named = mentionedItems(said, items).slice(0, 6);
  if (named.length > 1) {
    for (const it of named) {
      questions[`tier_${it.n}`] = {
        type: "choice",
        instructions: `What overall grade does the speaker give the item called "${clip(it.title, 100)}" in \`just_said\`? Ignore what they say about other items. An item only mentioned for comparison gets none.`,
        criteria: TIER_OPTIONS,
      };
    }
  }
  return {
    named,
    body: {
      model,
      state: {
        setting: "Someone is grading a set of items out loud, in tiers from S (best) to F (worst). An app listens and acts on what they say. This is live speech, so words may be misheard or cut off.",
        ...(description ? { what_to_judge: clip(description, 400) } : {}),
        on_screen: current ? { title: clip(current.title, 120), content: clip(current.snippet, 280) } : "nothing",
        said_before: before.map((s) => clip(s, 300)),
        just_said: clip(said, 800),
      },
      questions,
    },
  };
}

// The item question again, with the pictures themselves as the options.
export function imageRequests({ items, thumbs, said, before, onScreen, model }) {
  const pictured = items.filter((it) => thumbs.has(it.id));
  const out = [];
  for (let i = 0; i < pictured.length && out.length < MAX_IMAGE_REQUESTS; i += IMAGES_PER_REQUEST) {
    const batch = pictured.slice(i, i + IMAGES_PER_REQUEST);
    const assets = {};
    const options = {};
    for (const it of batch) {
      const ref = randomUUID();
      assets[ref] = { type: "image", format: "jpg", data_base64: thumbs.get(it.id).toString("base64") };
      options[`item_${it.n}`] = { title: clip(it.title, 120), picture: ref };
    }
    options[NONE] = "None of these pictures is being described";
    out.push({
      model,
      state: { said_before: before.map((s) => clip(s, 300)), just_said: clip(said, 800) },
      assets,
      questions: {
        item: {
          type: "choice",
          instructions: "Which picture does the speaker single out in `just_said` by what it looks like: its colours, shapes, objects or words? A remark that could fit any picture, or that names nothing visible, is none.",
          criteria: options,
        },
      },
    });
  }
  return out;
}

// Both modes' answers as one decision. Words win when they clearly name an item; otherwise a clear match by
// picture beats a guess or "this one".
export function readAnswers({ text, pictures, items, onScreen, named }) {
  const idOf = (option) => (option === THIS_ONE ? onScreen : items.find((it) => `item_${it.n}` === option)?.id) ?? null;
  const pick = (a) => ({ option: a.choice, p: a.probabilities?.[a.choice] ?? 0 });
  const a = text.answers;
  const words = pick(a.item);
  let item = { id: idOf(words.option), p: words.p, by: "words", pronoun: words.option === THIS_ONE };
  const seen = pictures.map((r) => pick(r.answers.item)).filter((x) => x.option !== NONE).sort((x, y) => y.p - x.p)[0];
  const literal = named.length > 0;
  if (seen && !literal && seen.p >= 0.6 && (item.pronoun || !item.id || seen.p > item.p)) item = { id: idOf(seen.option), p: seen.p, by: "picture", pronoun: false };
  const tierOf = (ans) => ({ tier: ans.choice === NONE ? null : ans.choice, p: ans.probabilities?.[ans.choice] ?? 0 });
  return {
    item,
    tier: tierOf(a.tier),
    verdict: a.verdict.noul,
    comment: a.comment.noul,
    command: a.command.choice === NONE ? null : a.command.choice,
    command_p: pick(a.command).p,
    each: named.length > 1 ? named.map((it) => ({ id: it.id, ...tierOf(a[`tier_${it.n}`]) })) : [],
  };
}

export function createVoice({ enabled, typesafeKey, openaiKey, model = "jev-1.14.0", sttModel = "gpt-live-transcribe", fetch = globalThis.fetch }) {
  const on = !!(enabled && typesafeKey);
  // Small JPEGs the page makes of its pictures (the server has no image library). Kept per person, so nobody can
  // swap what someone else's Jev sees; oldest out first. A page re-sends any the server has lost.
  const cache = new Map();
  let cached = 0;
  const drop = (key) => {
    cached -= cache.get(key)?.length ?? 0;
    cache.delete(key);
  };

  async function jev(body) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(JEV_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${typesafeKey}`, "content-type": "application/json", ...(body.assets ? { "typesafe-danger-zone-images": "true" } : {}) },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        console.error("Jev:", err.message);
        throw httpError(502, "Couldn't reach Jev.");
      }
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status === 529) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      console.error("Jev:", res.status, (await res.text()).slice(0, 400));
      throw httpError(502, res.status === 429 || res.status === 529 ? "Jev is busy." : `Jev refused the request (${res.status}).`);
    }
  }

  return {
    enabled: on,
    stt: openaiKey ? "openai" : "browser",

    // A key the page uses to open its own transcription socket; it must connect within a minute.
    async session(collection, items) {
      if (!openaiKey) return { stt: "browser" };
      const safe = (s) => clip(s, 60).replace(/[<>]/g, "");
      const keywords = [...new Set(items.map((it) => safe(it.title)).filter(Boolean))].slice(0, 60);
      let res;
      try {
        res = await fetch(OPENAI_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${openaiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            expires_after: { anchor: "created_at", seconds: 60 },
            session: {
              type: "transcription",
              audio: {
                input: {
                  format: { type: "audio/pcm", rate: 24000 },
                  noise_reduction: { type: "near_field" },
                  transcription: { model: sttModel, prompt: `Someone grading "${safe(collection.title)}" out loud, in tiers S, A, B, C, D and F.`, keywords },
                  turn_detection: null,
                },
              },
            },
          }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        console.error("Transcription key:", err.message);
        throw httpError(502, "Couldn't reach the transcription service.");
      }
      if (!res.ok) {
        console.error("Transcription key:", res.status, (await res.text()).slice(0, 400));
        throw httpError(502, "Couldn't start live transcription.");
      }
      return { stt: "openai", key: (await res.json()).value };
    },

    putThumb(raterId, itemId, buf) {
      if (buf.length > THUMB_BYTES || buf[0] !== 0xff || buf[1] !== 0xd8) throw httpError(400, "Send a JPEG of at most 150 KB.");
      const key = `${raterId}:${itemId}`;
      drop(key);
      cache.set(key, buf);
      cached += buf.length;
      while (cached > THUMB_CACHE_BYTES) drop(cache.keys().next().value);
    },

    async detect({ raterId, collection, items, said, before, onScreen }) {
      const started = Date.now();
      const thumbs = new Map();
      for (const it of items) {
        const buf = it.kind === "image" && cache.get(`${raterId}:${it.id}`);
        if (buf) thumbs.set(it.id, buf);
      }
      const args = { items, thumbs, said, before, onScreen, description: collection.description, model };
      const { body, named } = textRequest(args);
      // Pictures are a bonus: if that request fails, what the words say still counts.
      const visual = imageRequests(args).map((b) => jev(b).catch(() => null));
      const [text, ...pictures] = await Promise.all([jev(body), ...visual]);
      return {
        ...readAnswers({ text, pictures: pictures.filter(Boolean), items, onScreen, named }),
        need_thumbs: items.filter((it) => it.kind === "image" && !thumbs.has(it.id)).slice(0, IMAGES_PER_REQUEST * MAX_IMAGE_REQUESTS).map((it) => it.id),
        ms: Date.now() - started,
      };
    },
  };
}
