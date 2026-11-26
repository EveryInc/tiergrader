// Checks the voice experiment's Jev questions against labelled sentences, with real Jev calls (well under a cent):
//   TYPESAFE_API_KEY=... node scripts/eval-voice.mjs
// Run it after changing a question in src/voice.js or a threshold in public/voice-engine.js.
// The picture cases need the example logos as JPEGs (each side 280 to 1568 px), so they only run with
// --pictures <dir> holding 1.jpg to 6.jpg.
import { readFileSync } from "node:fs";
import { createVoice } from "../src/voice.js";
import { decide } from "../public/voice-engine.js";
import { EXAMPLES } from "../public/examples.js";

const voice = createVoice({ enabled: true, typesafeKey: process.env.TYPESAFE_API_KEY, model: process.env.JEV_MODEL || undefined });
if (!voice.enabled) throw new Error("Set TYPESAFE_API_KEY.");
const load = (slug) => {
  const ex = EXAMPLES.find((e) => e.slug === slug);
  return { collection: ex, items: ex.items.map((it, i) => ({ id: `i${i + 1}`, n: i + 1, title: it.title, kind: it.filename?.endsWith(".svg") ? "image" : "markdown", snippet: String(it.filename?.endsWith(".svg") ? "" : it.text ?? "").replace(/\s+/g, " ").slice(0, 280) })) };
};

// [what's on screen (item number, or 0), what was said before, the sentence, what should happen]
// Expected: show N / grade N TIER (several letters = any of them) / comment N / command X, or nothing.
const CASES = {
  intros: [
    [0, "", "Okay, let's start with intro A.", "show 1"],
    [0, "", "Let me look at the one about the spreadsheet.", "show 6"],
    [0, "", "Pull up number four.", "show 4"],
    [1, "", "Show me the inbox one.", "show 3"],
    [1, "", "This is incredible, easily the best thing here.", "grade 1 S"],
    [1, "", "This one's an A.", "grade 1 A"],
    [2, "", "Yeah, this is total garbage, I hate it.", "grade 2 F"],
    [2, "", "It's fine, nothing special.", "grade 2 C,B"],
    [4, "", "Pretty good, I'd give it a B.", "grade 4 B"],
    [4, "", "I like it a lot, it's just not quite the best.", "grade 4 A"],
    [5, "", "Intro C is an S for me.", "show 3; grade 3 S"],
    [5, "", "Not great, kind of weak honestly.", "grade 5 D"],
    [1, "", "Intro C is an S but intro E is an F.", "show 5; grade 3 S; grade 5 F"],
    [2, "", "The opening line is a total cliché, in today's fast-paced world.", "comment 2"],
    [6, "", "They should cut the last sentence, it lands better without it.", "comment 6"],
    [4, "", "I love the analogy with unit tests because it makes it click right away.", "comment 4; grade? 4 S,A,B"],
    [3, "", "It's an S because the inbox story is so specific and honest.", "grade 3 S; comment 3"],
    [1, "", "Hmm, let me think about this for a second.", ""],
    [1, "", "Hang on, my phone is ringing.", ""],
    [1, "", "So I had a great lunch today with my sister.", ""],
    [0, "", "Can you hear me? Is this thing on?", ""],
    [4, "", "I'm not sure if it's an A or a B yet.", ""],
    [4, "", "This is way better than intro B.", "grade? 4 S,A,B; comment? 4"],
    [4, "", "Next one.", "command next"],
    [4, "", "Wait, undo that.", "command undo"],
    [4, "", "Go back to the previous one.", "command previous"],
    [4, "", "Okay, close this and show me the board.", "command close"],
    [1, "It's an A.", "Actually no, make that a C.", "grade 1 C"],
    [3, "", "What does it say about the wedding?", ""],
    [5, "", "The bullet points feel like they were written by a committee.", "comment 5; grade? 5 D,F"],
    [2, "", "Dan said this one was an S, but I haven't decided.", ""],
    [1, "", "The example about forty people on a Monday is really vivid.", "comment 1; grade? 1 S,A,B"],
  ],
};
// Described by looks only, with nothing in the titles to go on.
const PICTURE_CASES = {
  logos: [
    [0, "", "I want to look at the one with the yellow circle on blue.", "show 2"],
    [0, "", "The green one with the little star.", "show 6"],
    [0, "", "Let's see the round stamp, the black one.", "show 5"],
    [1, "", "The one with the red square is really strong, easily an S.", "show 3; grade 3 S"],
    [1, "", "The gradient one is awful.", "show 4; grade 4 F"],
    [0, "", "The plain black serif word on cream is elegant, I'd say A.", "show 1; grade 1 A; comment? 1"],
    [2, "", "I love this one, it's the best.", "grade 2 S"],
    [2, "", "This one is boring, it's a D.", "grade 2 D"],
    [2, "", "The yellow circle feels like a sunrise, which fits a reading app.", "comment 2; grade? 2 A,S"],
    [6, "", "The star is too small to read at icon size.", "comment 6"],
    [3, "", "Let me grab some coffee first.", ""],
    [5, "", "Logo A is better than this.", ""],
    [5, "", "Next one.", "command next"],
    [1, "", "The letter spacing is too tight on it.", "comment 1"],
    [1, "", "Which one had the purple elephant?", ""],
    [4, "", "Give logo F a C.", "show 6; grade 6 C"],
  ],
};

function judge(expected, got) {
  const want = expected.split(";").map((s) => s.trim()).filter(Boolean);
  const left = got.slice();
  for (const w of want) {
    const [verb, n, tiers] = w.split(" ");
    const optional = verb.endsWith("?");
    const i = left.findIndex((g) => {
      const [gv, gn, gt] = g.split(" ");
      return gv === verb.replace("?", "") && gn === n && (!tiers || tiers.split(",").includes(gt));
    });
    if (i !== -1) left.splice(i, 1);
    else if (!optional) return false;
  }
  return left.length === 0;
}

let pass = 0, total = 0;
const times = [];
async function run(name, { collection, items }, cases, raterId = "eval") {
  for (const [screen, before, said, expected] of cases) {
    const onScreen = screen ? items[screen - 1].id : null;
    const d = await voice.detect({ raterId, collection, items, said, before: before ? [before] : [], onScreen });
    times.push(d.ms);
    const n = (id) => items.find((it) => it.id === id).n;
    const got = decide(d, { text: said, done: true, onScreen, memory: {} }).map((a) => (a.type === "command" ? `command ${a.command}` : a.type === "grade" ? `grade ${n(a.item)} ${a.tier}` : `${a.type} ${n(a.item)}`));
    const ok = judge(expected, got);
    total++;
    pass += ok;
    const why = `item ${d.item.id}@${d.item.p.toFixed(2)}/${d.item.by} tier ${d.tier.tier}@${d.tier.p.toFixed(2)} verdict ${d.verdict.toFixed(2)} comment ${d.comment.toFixed(2)} cmd ${d.command}@${d.command_p.toFixed(2)}`;
    console.log(`${ok ? "ok  " : "MISS"} [${name}] "${said}"  want: ${expected || "nothing"}  got: ${got.join("; ") || "nothing"}${ok && !process.argv.includes("-v") ? "" : `\n       ${why}`}`);
  }
}
for (const [slug, cases] of Object.entries(CASES)) await run(slug, load(slug), cases);
if (process.argv.includes("--pictures")) {
  const dir = process.argv[process.argv.indexOf("--pictures") + 1];
  for (const [slug, cases] of Object.entries(PICTURE_CASES)) {
    const set = load(slug);
    for (const it of set.items) voice.putThumb("eval", it.id, readFileSync(`${dir}/${it.n}.jpg`));
    await run(slug, set, cases);
  }
}
times.sort((a, b) => a - b);
console.log(`\n${pass}/${total} right. Jev time per sentence: median ${times[times.length >> 1]} ms, slowest ${times.at(-1)} ms.`);
