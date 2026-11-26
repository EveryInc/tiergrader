// Turns the microphone into 24 kHz 16-bit mono in 100 ms chunks, each with its loudness.
const RATE = 24000;
const CHUNK = RATE / 10;

class Mic extends AudioWorkletProcessor {
  out = new Int16Array(CHUNK);
  n = 0;
  sum = 0;
  at = 0; // where the next output sample falls, in input samples past the start of this block
  last = 0;
  process([input]) {
    const x = input?.[0];
    if (!x) return true;
    const step = sampleRate / RATE;
    while (this.at < x.length) {
      const i = Math.floor(this.at);
      const a = i === 0 ? this.last : x[i - 1];
      const v = Math.max(-1, Math.min(1, a + (x[i] - a) * (this.at - i)));
      this.out[this.n++] = v * 32767;
      this.sum += v * v;
      if (this.n === CHUNK) {
        this.port.postMessage({ pcm: this.out.buffer, rms: Math.sqrt(this.sum / CHUNK) }, [this.out.buffer]);
        this.out = new Int16Array(CHUNK);
        this.n = this.sum = 0;
      }
      this.at += step;
    }
    this.at -= x.length;
    this.last = x[x.length - 1];
    return true;
  }
}
registerProcessor("mic", Mic);
