// The voice experiment, in the page: microphone -> live transcript -> Jev (through our server) -> the board.
// Audio goes from the browser straight to the transcription service; our server only sees words.
import { Transcript, decide } from "./voice-engine.js";

const PREROLL = 3; // 100 ms chunks kept from before speech starts, so first words aren't clipped
const SILENCE_CHUNKS = 7; // a pause this long ends a turn
const MAX_TURN_CHUNKS = 300;
const MIC_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>`;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

// ---------- transcription ----------

const micError = (err) =>
  err.name === "NotAllowedError" ? "The browser blocked the microphone. Allow it for this site, then try again." : err.name === "NotFoundError" ? "No microphone found." : err.message;

// Each source calls onDelta(turn, more) / onText(turn, text, final), onLevel(0..1) and onEnd(error?) and returns stop().
async function openaiSource(key, on) {
  let stopped = false;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    throw new Error(micError(err));
  }
  const ctx = new AudioContext();
  let ws;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const t of stream.getTracks()) t.stop();
    ctx.close().catch(() => {});
    ws?.close();
  };
  try {
    await ctx.audioWorklet.addModule("/static/voice-worklet.js");
    await ctx.resume();
    ws = new WebSocket("wss://api.openai.com/v1/realtime?intent=transcription", ["realtime", `openai-insecure-api-key.${key}`]);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = ws.onclose = () => reject(new Error("Couldn't connect to live transcription."));
    });
  } catch (err) {
    stop();
    throw err;
  }
  const end = (err) => {
    if (stopped) return;
    stop();
    on.end(err);
  };
  ws.onclose = () => end(new Error("Live transcription dropped."));
  ws.onerror = null;
  stream.getAudioTracks()[0].onended = () => end(new Error("The microphone was disconnected."));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === "conversation.item.input_audio_transcription.delta") on.delta(m.item_id, m.delta ?? "");
    else if (m.type === "conversation.item.input_audio_transcription.completed") on.text(m.item_id, m.transcript ?? "", true);
    else if (m.type === "conversation.item.input_audio_transcription.failed") on.text(m.item_id, null, true);
    else if (m.type === "error") console.warn("Transcription:", m.error?.message);
  };
  const send = (value) => ws.readyState === 1 && ws.send(JSON.stringify(value));
  const append = (pcm) => {
    const bytes = new Uint8Array(pcm);
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    send({ type: "input_audio_buffer.append", audio: btoa(bin) });
  };
  // Only speech is sent: quiet stretches stay here, and a pause closes the turn.
  let floor = 0.01;
  let before = [];
  let speaking = 0;
  let loud = 0;
  let quiet = 0;
  const node = new AudioWorkletNode(ctx, "mic", { numberOfOutputs: 0 });
  node.port.onmessage = ({ data: { pcm, rms } }) => {
    if (stopped) return;
    on.level(Math.min(1, rms * 8));
    const voiced = rms > Math.max(0.008, Math.min(0.05, floor * 2.5));
    if (!voiced || rms < floor) floor = floor * 0.95 + rms * 0.05;
    if (!speaking) {
      before.push(pcm);
      if (before.length > PREROLL) before.shift();
      loud = voiced ? loud + 1 : 0;
      if (loud < 2) return;
      for (const p of before) append(p);
      before = [];
      speaking = 1;
      quiet = 0;
      return;
    }
    append(pcm);
    speaking++;
    quiet = voiced ? 0 : quiet + 1;
    if (quiet >= SILENCE_CHUNKS || speaking >= MAX_TURN_CHUNKS) {
      send({ type: "input_audio_buffer.commit" });
      speaking = loud = 0;
    }
  };
  ctx.createMediaStreamSource(stream).connect(node);
  return stop;
}

// Without a transcription key on the server: the browser's own speech recognition (Chrome, Edge, Safari).
async function browserSource(on) {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) throw new Error("This browser has no speech recognition. Try Chrome or Safari.");
  let stopped = false;
  let run = 0;
  let began = 0;
  let quick = 0;
  const rec = new SR();
  rec.continuous = rec.interimResults = true;
  rec.lang = navigator.language || "en-US";
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) on.text(`b${run}-${i}`, e.results[i][0].transcript.trim(), e.results[i].isFinal);
  };
  const fail = (message) => {
    if (stopped) return;
    stopped = true;
    on.end(new Error(message), { retry: false });
  };
  rec.onerror = (e) => {
    if (["not-allowed", "service-not-allowed"].includes(e.error)) fail("The browser blocked the microphone or speech recognition.");
    else if (e.error === "audio-capture") fail("No microphone found.");
  };
  // Browsers stop after a while of silence; carry on, unless it keeps stopping at once.
  rec.onend = () => {
    if (stopped) return;
    quick = Date.now() - began < 1000 ? quick + 1 : 0;
    if (quick > 3) return fail("The browser's speech recognition keeps stopping.");
    run++;
    began = Date.now();
    rec.start();
  };
  began = Date.now();
  rec.start();
  return () => {
    stopped = true;
    rec.stop();
  };
}

// ---------- pictures ----------

// Jev takes JPEGs with sides of 280 to 1568 px: fit the picture in 448, and pad whichever side is shorter than 280.
async function thumbnail(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const [w, h] = [img.naturalWidth || 448, img.naturalHeight || 448];
  const scale = 448 / Math.max(w, h);
  const [dw, dh] = [Math.round(w * scale), Math.round(h * scale)];
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.max(280, dw), height: Math.max(280, dh) });
  const c = canvas.getContext("2d");
  c.fillStyle = "#fff";
  c.fillRect(0, 0, canvas.width, canvas.height);
  c.drawImage(img, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("No picture"))), "image/jpeg", 0.8));
}

// ---------- the panel ----------

// host: { api, items(), onScreen(), start(), show(id), grade(id, tier) -> undo(), comment(id, text) -> promise of undo(),
//         step(n), close(), changed(on), colors }
export function createVoice(host) {
  const dock = document.createElement("section");
  dock.className = "voice-dock";
  dock.setAttribute("aria-label", "Voice grading");
  dock.hidden = true;
  dock.innerHTML = `
    <div class="voice-side"><span class="voice-state"><i class="voice-dot"></i><span data-v="state"></span></span><span class="voice-tag">Experiment</span><button class="btn small" type="button" data-v="stop">Stop</button></div>
    <p class="voice-text" data-v="text"></p>
    <ol class="voice-feed" data-v="feed" aria-live="polite"></ol>`;
  document.body.append(dock);
  const el = (name) => dock.querySelector(`[data-v="${name}"]`);

  let on = false;
  let starting = false;
  let epoch = 0; // bumped on start and stop, so answers for an earlier session are dropped
  let stopSource = null;
  let retries = 0;
  let transcript = new Transcript();
  let units = new Map(); // sentence key -> { judged, memory, finished, tries }
  let busy = false;
  let feed = []; // newest first: { html, undo }
  let lastItem = null;
  const noThumb = new Set();

  const status = (text) => (el("state").textContent = text);

  function renderText() {
    const list = transcript.units().slice(-6);
    el("text").innerHTML = list.length
      ? list.map((u) => `<span class="${u.done ? "" : "live"}">${esc(u.text)}</span>`).join(" ")
      : `<span class="hint">Say which one you're looking at (“let's see the spreadsheet one”), how you feel about it, and why. “Next one” and “undo that” work too.</span>`;
    el("text").scrollTop = el("text").scrollHeight;
  }
  function renderFeed() {
    el("feed").innerHTML = feed.map((f, i) => `<li>${f.html}${f.undo ? `<button type="button" data-undo="${i}" aria-label="Undo this" title="Undo this">↺</button>` : ""}</li>`).join("");
  }
  function log(html, undo = null) {
    feed.unshift({ html, undo });
    feed.length = Math.min(feed.length, 30);
    renderFeed();
  }
  async function undoEntry(f) {
    const { undo } = f;
    f.undo = null; // once only, however often it's pressed
    renderFeed();
    try {
      await undo();
      feed = feed.filter((x) => x !== f);
    } catch (err) {
      f.undo = undo;
      status(err.message);
    }
    renderFeed();
  }

  async function act(a) {
    const it = a.item && host.items().find((x) => x.id === a.item);
    if (a.item && !it) return;
    if (it) lastItem = it.id;
    const name = it && `<b>${esc(it.title)}</b>`;
    if (a.type === "show") {
      host.show(it.id);
      log(`Opened ${name}${a.by === "picture" ? " by its picture" : ""}`);
    } else if (a.type === "grade") {
      const undo = host.grade(it.id, a.tier);
      if (undo) log(`<span class="tier-pill" style="--tier:${host.colors[a.tier]}">${a.tier}</span> ${name}`, undo);
    } else if (a.type === "comment") {
      try {
        log(`Comment on ${name}: “${esc(a.text)}”`, await host.comment(it.id, a.text));
      } catch (err) {
        log(`Couldn't save a comment on ${name}: ${esc(err.message)}`);
      }
    } else if (a.command === "undo") {
      const f = feed.find((x) => x.undo);
      if (f) await undoEntry(f);
      else status("Nothing to undo");
    } else if (a.command === "close") host.close();
    else {
      host.step(a.command === "next" ? 1 : -1);
      lastItem = host.onScreen();
    }
  }

  // One sentence at a time, in order, because "this one" depends on what the sentence before it opened. The sentence
  // still being said is judged again as it grows.
  async function pump() {
    if (busy || !on) return;
    const mine = epoch;
    const all = transcript.units();
    const rec = (u) => units.get(u.key) ?? units.set(u.key, { judged: "", memory: {}, finished: false, tries: 0 }).get(u.key);
    const i = all.findIndex((u) => {
      const r = rec(u);
      return !r.finished && (u.done || (u.text !== r.judged && u.text.split(/\s+/).length >= 2));
    });
    if (i === -1) return;
    const u = all[i];
    const r = rec(u);
    busy = true;
    try {
      const onScreen = r.screen ?? host.onScreen() ?? (host.items().some((x) => x.id === lastItem) ? lastItem : null);
      r.judged = u.text;
      const d = await host.api("/voice/detect", { method: "POST", json: { said: u.text, before: all.slice(Math.max(0, i - 3), i).map((x) => x.text), on_screen: onScreen } });
      if (mine !== epoch) return;
      status("Listening");
      for (const a of decide(d, { text: u.text, done: u.done, onScreen: host.onScreen() && onScreen, memory: r.memory })) {
        await act(a);
        if (mine !== epoch) return;
      }
      if (u.done) r.finished = true;
      // "This one" later in the same sentence still means what was on screen when it began, or what it just opened.
      else r.screen = r.memory.shown ?? onScreen;
      sendThumbs(d.need_thumbs ?? []);
    } catch (err) {
      if (mine !== epoch) return;
      status(err.message);
      if (err.status === 404) return stop(err.message);
      if (u.done && ++r.tries >= 3) {
        r.finished = true;
        log(`Missed: “${esc(u.text)}”`);
      }
      await new Promise((resolve) => setTimeout(resolve, err.status === 429 ? 3000 : 700));
    } finally {
      busy = false;
      if (on) setTimeout(pump, 120);
    }
  }

  let sending = false;
  async function sendThumbs(ids) {
    ids = ids.filter((id) => !noThumb.has(id));
    if (sending || !ids.length) return;
    sending = true;
    for (const id of ids) {
      if (!on) break;
      try {
        await host.api(`/voice/thumbs/${id}`, { method: "PUT", body: await thumbnail(`/f/${id}`) });
      } catch (err) {
        // A picture this browser can't draw stays findable by its title.
        if (err.status !== 429) noThumb.add(id);
        else break;
      }
    }
    sending = false;
  }

  async function connect(mine) {
    const s = await host.api("/voice/session", { method: "POST", json: {} });
    if (mine !== epoch) return;
    const handlers = {
      delta: (turn, more) => { transcript.delta(turn, more); heard(); },
      text: (turn, text, final) => {
        transcript.set(turn, text ?? transcript.turns.get(turn)?.text ?? "", final);
        heard();
      },
      level: (v) => dock.style.setProperty("--level", v.toFixed(2)),
      end: (err, { retry = true } = {}) => {
        if (mine !== epoch) return;
        if (!retry || retries >= 3) return stop(err.message);
        retries++;
        status("Reconnecting…");
        setTimeout(() => mine === epoch && connect(mine).catch((e) => mine === epoch && stop(e.message)), 800 * retries);
      },
    };
    const heard = () => {
      if (mine !== epoch) return;
      retries = 0;
      renderText();
      pump();
    };
    const stopper = s.stt === "openai" ? await openaiSource(s.key, handlers) : await browserSource(handlers);
    if (mine !== epoch) return stopper(); // stopped while connecting
    stopSource = stopper;
    status("Listening");
  }

  async function start() {
    if (on || starting) return;
    starting = true;
    const mine = ++epoch;
    on = true;
    retries = 0;
    transcript = new Transcript();
    units = new Map();
    feed = [];
    lastItem = null;
    dock.hidden = false;
    dock.classList.remove("off");
    el("stop").textContent = "Stop";
    document.body.classList.add("voice-on");
    host.start();
    host.changed(true);
    status("Connecting…");
    renderText();
    renderFeed();
    try {
      await connect(mine);
      if (mine === epoch) sendThumbs(host.items().filter((it) => it.kind === "image").slice(0, 64).map((it) => it.id));
    } catch (err) {
      if (mine === epoch) stop(err.message);
    } finally {
      starting = false;
    }
  }

  // With a message, the panel stays so the reason and the list of what happened can be read.
  function stop(message = "") {
    epoch++;
    on = false;
    stopSource?.();
    stopSource = null;
    dock.style.setProperty("--level", 0);
    if (message) {
      status(message);
      dock.classList.add("off");
      el("stop").textContent = "Close";
    } else {
      dock.hidden = true;
      document.body.classList.remove("voice-on");
    }
    host.changed(false);
  }

  dock.addEventListener("click", (e) => {
    const undo = e.target.closest("[data-undo]");
    if (undo) return feed[undo.dataset.undo]?.undo && undoEntry(feed[undo.dataset.undo]);
    if (e.target.closest('[data-v="stop"]')) stop();
  });
  window.addEventListener("pagehide", () => on && stop());

  return { toggle: () => (on ? stop() : start()), get on() { return on; }, icon: MIC_ICON };
}
