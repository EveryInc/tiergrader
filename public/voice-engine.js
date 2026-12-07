// The voice experiment's logic, with no page or network in it: cutting a live transcript into sentences,
// and turning Jev's probabilities for a sentence into things to do. Used by the page, the server and tests.

const norm = (s) => ` ${String(s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const STOP = new Set("a an the and or but of to in on is it its this that one i you for with was are be so about let lets look at".split(" "));

// Items whose full title is said word for word. A title inside a longer said title doesn't count twice.
export function mentionedItems(said, items) {
  let s = norm(said);
  const found = [];
  const byLength = items.map((it) => ({ it, t: norm(it.title) })).filter((x) => x.t.trim()).sort((a, b) => b.t.length - a.t.length);
  for (const { it, t } of byLength) {
    if (!s.includes(t)) continue;
    found.push({ it, at: s.indexOf(t) });
    s = s.split(t).join(` ${"\u0000".repeat(Math.max(1, t.length - 2))} `);
  }
  return found.sort((a, b) => a.at - b.at).map((x) => x.it);
}

// With more items than Jev should choose between, the ones sharing the most words with what was said.
export function shortlist(items, said, max, keepId) {
  if (items.length <= max) return items;
  const words = new Set(norm(said).trim().split(" ").filter((w) => w && !STOP.has(w)));
  const score = (it) => (it.id === keepId ? 1e6 : norm(`${it.title} ${it.title} ${it.snippet} ${it.n}`).trim().split(" ").reduce((s, w) => s + (words.has(w) ? 1 : 0), 0));
  return items.map((it, i) => ({ it, i, s: score(it) })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, max).map((x) => x.it);
}

// "A is great. B is" -> ["A is great.", "B is"]. A full stop needs a space after it, so 4.5 stays whole.
export function sentences(text) {
  return String(text ?? "").split(/(?<=[.!?…]["'”’)]?)\s+/).map((s) => s.trim()).filter(Boolean);
}

// The transcript so far, as turns of sentences. Each sentence keeps its key while its words are still arriving.
export class Transcript {
  turns = new Map();
  delta(id, more) {
    const t = this.turns.get(id);
    if (t?.final) return;
    this.turns.set(id, { text: (t?.text ?? "") + more, final: false });
  }
  set(id, text, final) {
    this.turns.set(id, { text, final });
  }
  // [{ key, text, done }] in order. A sentence is done once another follows it or its turn ended.
  units() {
    const out = [];
    for (const [id, t] of this.turns) {
      const list = sentences(t.text);
      list.forEach((text, i) => out.push({ key: `${id}:${i}`, text, done: t.final || i < list.length - 1 }));
    }
    return out;
  }
}

export const THRESHOLDS = {
  show: 0.6, // call an item up
  showEarly: 0.75, // ...mid-sentence
  grade: 0.5, // the tier's probability, once the sentence is over
  verdict: 0.6, // ...and that it's a verdict at all
  early: 0.8, // both of those, mid-sentence, twice running
  comment: 0.7,
  command: 0.75,
};

// memory: what this sentence has already caused ({ shown, graded: { item: tier }, commented, commanded, lastTier }),
// kept by the caller per sentence and updated here. Returns actions in the order to do them.
export function decide(d, { text, done, onScreen, memory, t = THRESHOLDS }) {
  const actions = [];
  const words = text.trim().split(/\s+/).length;
  if (d.command && d.command_p >= t.command) {
    // Commands wait for the end of the sentence: "go back... to what I was saying" isn't one.
    if (done && !memory.commanded) {
      memory.commanded = true;
      actions.push({ type: "command", command: d.command });
    }
    return actions;
  }
  const sure = d.item.id && d.item.p >= t.show;
  const target = sure ? d.item.id : null;
  const many = d.each.length > 1;
  // "This one" never opens anything, or any remark after the reader is closed would bring the last card back.
  if (target && !many && !d.item.pronoun && target !== onScreen && memory.shown !== target && (done || (words >= 2 && d.item.p >= t.showEarly))) {
    memory.shown = target;
    actions.push({ type: "show", item: target, by: d.item.by });
  }
  const grade = (item, tier) => {
    if (!item || (memory.graded ??= {})[item] === tier) return;
    memory.graded[item] = tier;
    actions.push({ type: "grade", item, tier });
  };
  if (many) {
    if (done && d.verdict >= t.verdict) {
      for (const e of d.each) if (e.tier && e.p >= t.grade) grade(e.id, e.tier);
    }
    const last = [...actions].reverse().find((a) => a.type === "grade")?.item ?? (done ? target : null);
    if (last && last !== onScreen && memory.shown !== last) {
      memory.shown = last;
      actions.unshift({ type: "show", item: last, by: "words" });
    }
  } else if (target && d.tier.tier) {
    const key = `${target} ${d.tier.tier}`;
    const ok = done ? d.verdict >= t.verdict && d.tier.p >= t.grade : d.verdict >= t.early && d.tier.p >= t.early && memory.lastTier === key;
    memory.lastTier = key;
    if (ok) grade(target, d.tier.tier);
  } else memory.lastTier = null;
  if (done && target && d.comment >= t.comment && !memory.commented && words >= 3) {
    memory.commented = true;
    actions.push({ type: "comment", item: target, text: text.trim() });
  }
  return actions;
}
