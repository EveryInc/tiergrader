import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { createVoice, imageRequests, readAnswers, textRequest } from "../src/voice.js";
import { Transcript, decide, mentionedItems, sentences, shortlist } from "../public/voice-engine.js";

const items = ["Intro A", "Intro B", "Intro"].map((title, i) => ({ id: `i${i + 1}`, n: i + 1, title, snippet: "", kind: "markdown" }));
const said = (over = {}) => ({ item: { id: "i1", p: 0.95, by: "words", pronoun: false }, tier: { tier: null, p: 0.9 }, verdict: 0.1, comment: 0.1, command: null, command_p: 0.99, each: [], ...over });
const go = (d, over = {}) => decide(d, { text: "some words said here", done: true, onScreen: "i1", memory: {}, ...over });

async function serve(options, fn) {
  const server = createApp({ dataDir: ":memory:", publicUrl: "", createKey: "", seedExamples: false, ...options });
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, path, body, raw) => {
    const res = await fetch(base + path, { method, headers: raw ? {} : { "content-type": "application/json" }, body: raw ?? (body && JSON.stringify(body)) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: res.headers.get("content-type").includes("json") ? JSON.parse(text) : text };
  };
  try {
    const c = (await call("POST", "/api/collections", { title: "T" })).body;
    const api = new URL(c.api_url).pathname;
    await call("POST", `${api}/items`, { items: [{ title: "One", text: "one" }, { title: "Two", text: "two" }] });
    const raters = (await call("POST", `${api}/raters`, { names: "Kieran, Dan" })).body.raters.map((r) => `/api${new URL(r.url).pathname}`);
    await fn({ call, api, raters, owner: new URL(c.owner_url).pathname, server });
  } finally {
    server.closeStreams();
    server.close();
  }
}

test("a transcript splits into sentences that keep their keys while words arrive", () => {
  assert.deepEqual(sentences("It's a 4.5 out of five. Next!  Ok"), ["It's a 4.5 out of five.", "Next!", "Ok"]);
  const t = new Transcript();
  t.delta("x", "This is great. And");
  assert.deepEqual(t.units().map((u) => [u.key, u.done]), [["x:0", true], ["x:1", false]]);
  t.delta("x", " this");
  t.set("x", "This is great. And this too.", true);
  t.delta("x", " late");
  assert.deepEqual(t.units().at(-1), { key: "x:1", text: "And this too.", done: true });
});

test("titles said word for word are found, and longer titles win", () => {
  assert.deepEqual(mentionedItems("intro b, then Intro A!", items).map((x) => x.id), ["i2", "i1"]);
  assert.deepEqual(mentionedItems("introduce Intro Bees", items).map((x) => x.id), ["i3"]);
  assert.deepEqual(shortlist(items, "intro b please", 1, null).map((x) => x.id), ["i2"]);
});

test("grades need a verdict; mid-sentence they need to hold twice", () => {
  const s = { tier: { tier: "S", p: 0.95 }, verdict: 0.95 };
  assert.deepEqual(go(said(s)), [{ type: "grade", item: "i1", tier: "S" }]);
  assert.deepEqual(go(said({ ...s, verdict: 0.3 })), []);
  const memory = {};
  assert.deepEqual(go(said(s), { done: false, memory }), []);
  assert.equal(go(said(s), { done: false, memory })[0].tier, "S");
  assert.deepEqual(go(said(s), { memory }), [], "not graded twice");
  assert.equal(go(said({ ...s, tier: { tier: "F", p: 0.9 } }), { memory })[0].tier, "F", "the end of the sentence can change it");
});

test("items open once, comments wait for the sentence to end, commands stand alone", () => {
  const memory = {};
  const d = said({ item: { id: "i2", p: 0.9, by: "words" }, comment: 0.9 });
  assert.deepEqual(go(d, { done: false, memory }).map((a) => a.type), ["show"]);
  assert.deepEqual(go(d, { memory }).map((a) => a.type), ["comment"]);
  assert.deepEqual(go(d, { memory }), []);
  assert.deepEqual(go(said({ item: { id: "i1", p: 1, pronoun: true } }), { onScreen: null }), [], "'this one' never reopens a closed card");
  assert.deepEqual(go(said({ command: "undo", command_p: 0.9, tier: { tier: "S", p: 1 }, verdict: 1 })), [{ type: "command", command: "undo" }]);
  assert.deepEqual(go(said({ command: "undo", command_p: 0.9 }), { done: false }), []);
});

test("two items in one sentence each get their own grade", () => {
  const d = said({ verdict: 0.9, each: [{ id: "i1", tier: "S", p: 0.9 }, { id: "i2", tier: "F", p: 0.9 }] });
  assert.deepEqual(go(d), [{ type: "show", item: "i2", by: "words" }, { type: "grade", item: "i1", tier: "S" }, { type: "grade", item: "i2", tier: "F" }]);
});

test("Jev requests stay within its rules, and pictures only override words that don't name an item", () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ id: `m${i}`, n: i + 1, title: `Post ${i + 1}`, snippet: "x" }));
  const { body } = textRequest({ items: many, said: "post 399", before: [], onScreen: null, description: "", model: "m" });
  const options = Object.keys(body.questions.item.criteria);
  assert.ok(options.length <= 122 && options.includes("item_399") && !options.includes("on_screen"));

  const thumbs = new Map([["i1", Buffer.from("a")], ["i2", Buffer.from("b")]]);
  const [img] = imageRequests({ items, thumbs, said: "the red one", before: [], onScreen: null, model: "m" });
  assert.equal(Object.keys(img.assets).length, 2);
  for (const ref of Object.keys(img.assets)) assert.ok(JSON.stringify(img.questions).includes(ref), "every picture is referenced");

  const choice = (c, p = 0.9) => ({ choice: c, probabilities: { [c]: p } });
  const text = { answers: { item: choice("on_screen"), tier: choice("none"), verdict: { noul: 0 }, comment: { noul: 0 }, command: choice("none") } };
  const pictures = [{ answers: { item: choice("item_2", 0.8) } }];
  assert.deepEqual(readAnswers({ text, pictures, items, onScreen: "i1", named: [] }).item, { id: "i2", p: 0.8, by: "picture", pronoun: false });
  assert.equal(readAnswers({ text, pictures, items, onScreen: "i1", named: [items[0]] }).item.id, "i1");
});

test("the server's keys never reach the page, and a failed picture request still leaves the words", async () => {
  const sent = [];
  const answer = { answers: { item: { choice: "none", probabilities: { none: 1 } }, tier: { choice: "none", probabilities: { none: 1 } }, verdict: { noul: 0 }, comment: { noul: 0 }, command: { choice: "none", probabilities: { none: 1 } } } };
  const voice = createVoice({
    typesafeKey: "ts-secret", openaiKey: "oa-secret",
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      sent.push({ url, body });
      if (url.includes("openai")) return Response.json({ value: "ek_short" });
      return body.assets ? new Response("no", { status: 400 }) : Response.json(answer);
    },
  });
  assert.deepEqual(await voice.session({ title: "<b>" }, items), { key: "ek_short" });
  assert.equal(sent[0].body.expires_after.seconds, 60);
  voice.putThumb("r", "i1", Buffer.from([0xff, 0xd8, 1]));
  assert.throws(() => voice.putThumb("r", "i1", Buffer.from("<svg>")), /JPEG/);
  const err = console.error;
  console.error = () => {};
  const pics = items.map((it) => ({ ...it, kind: "image" }));
  const d = await voice.detect({ raterId: "r", collection: {}, items: pics, said: "hi", before: [], onScreen: null });
  console.error = err;
  assert.equal(d.item.id, null);
  assert.deepEqual(d.need_thumbs, ["i2", "i3"]);
  assert.ok(sent.some((x) => x.body.assets));
  // Another person's pictures aren't used.
  assert.equal((await voice.detect({ raterId: "other", collection: {}, items: pics, said: "hi", before: [], onScreen: null })).need_thumbs.length, 3);
});

test("comments: yours to add and remove, the owner's to moderate, hidden with rankings", async () => {
  await serve({}, async ({ call, api, raters: [kieran, dan], server }) => {
    const item = (await call("GET", kieran)).body.items[0].id;
    const made = await call("POST", `${kieran}/comments`, { item_id: item, text: " Cut the ending ", voice: true });
    assert.equal(made.status, 201);
    assert.deepEqual([made.body.text, made.body.voice, made.body.name], ["Cut the ending", true, "Kieran"]);
    assert.equal((await call("POST", `${kieran}/comments`, { item_id: item, text: "  " })).status, 400);
    assert.equal((await call("POST", `${kieran}/comments`, { item_id: "nope", text: "x" })).status, 400);
    const other = await call("POST", "/api/collections", { title: "Other" });
    const [theirs] = (await call("POST", `${new URL(other.body.api_url).pathname}/items`, { items: [{ text: "x" }] })).body.added;
    assert.equal((await call("POST", `${kieran}/comments`, { item_id: theirs.id, text: "x" })).status, 400, "not on another collection's items");

    assert.equal((await call("GET", dan)).body.comments.length, 1);
    await call("PATCH", api, { show_others: false });
    assert.equal((await call("GET", dan)).body.comments.length, 0);
    assert.equal((await call("GET", kieran)).body.comments.length, 1);
    const row = (await call("GET", `${api}/results`)).body.items.find((i) => i.id === item);
    assert.deepEqual(row.comments, [{ name: "Kieran", text: "Cut the ending" }]);

    assert.equal((await call("DELETE", `${dan}/comments/${made.body.id}`)).status, 404);
    assert.equal((await call("DELETE", `${api}/comments/${made.body.id}`)).status, 200);
    await call("POST", `${api}/comments`, { item_id: item, text: "Owner here" });
    assert.equal((await call("GET", api)).body.comments[0].text, "Owner here");
    await call("DELETE", `${api}/items/${item}`);
    assert.equal(server.store.db.prepare("SELECT COUNT(*) AS n FROM comments").get().n, 0);
  });
});

test("voice needs both keys, and never shows for guests", async () => {
  const csp = (r) => r.headers.get("content-security-policy");
  for (const keys of [{ typesafeKey: "k" }, { openaiKey: "k" }, {}]) {
    await serve({ voice: keys }, async ({ call, raters: [kieran], owner }) => {
      assert.equal((await call("POST", `${kieran}/voice/detect`, { said: "hi" })).status, 404);
      const page = await call("GET", owner);
      assert.ok(page.body.includes('"voice":false') && !csp(page).includes("openai"));
    });
  }
  // A server with no sign-in that isn't public is someone's own machine: whoever runs it gets voice.
  await serve({ voice: { typesafeKey: "k", openaiKey: "secret-oa" }, seedExamples: true }, async ({ call, raters: [kieran], owner, server }) => {
    const page = await call("GET", owner);
    assert.ok(page.body.includes('"voice":true') && csp(page).includes("wss://api.openai.com") && !page.body.includes("secret-oa"));
    assert.ok(!csp(await call("GET", "/")).includes("openai"));
    assert.equal((await call("POST", `${kieran}/voice/detect`, { said: " " })).status, 400);
    const c = server.store.db.prepare("SELECT id FROM collections WHERE example_slug IS NOT NULL").get();
    const guest = server.store.addRater(c.id, "You", { guest: true });
    assert.equal((await call("POST", `/api/r/${guest.token}/voice/session`, {})).status, 404);
    assert.ok((await call("GET", `/r/${guest.token}`)).body.includes('"voice":false'));
  });
});
