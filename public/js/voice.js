// Voice in (Web Speech recognition) and voice out (speech synthesis, sentence-by-sentence while streaming).
import { toSpeech } from './markdown.js';

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

export class Voice {
  constructor({ onInterim, onFinal, onListenChange, onSpeakChange, onBoundary }) {
    Object.assign(this, { onInterim, onFinal, onListenChange, onSpeakChange, onBoundary });
    this.listening = false;
    this.speaking = false;
    this.voiceURI = '';
    this.rate = 1.05;
    this.queue = 0;
    this.segment = '';
    this.spokenTo = 0;
    if ('speechSynthesis' in window) {
      speechSynthesis.addEventListener?.('voiceschanged', () => this.onVoices?.());
    }
  }

  get canListen() { return !!Recognition; }
  get canSpeak() { return 'speechSynthesis' in window; }

  voices() {
    if (!this.canSpeak) return [];
    return speechSynthesis.getVoices().slice().sort((a, b) => (b.localService - a.localService) || a.name.localeCompare(b.name));
  }

  // ---------- listening ----------
  listen(lang) {
    if (!Recognition || this.listening) return;
    this.cancelSpeech();
    const rec = new Recognition();
    rec.lang = lang || navigator.language || 'en-US';
    rec.interimResults = true;
    rec.continuous = false;
    let finalText = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) finalText += r[0].transcript;
        else interim += r[0].transcript;
      }
      this.onInterim?.((finalText + interim).trim());
    };
    rec.onerror = (e) => { this.error = e.error; };
    rec.onend = () => {
      this.listening = false;
      this.rec = null;
      this.onListenChange?.(false, this.error);
      this.error = null;
      if (finalText.trim()) this.onFinal?.(finalText.trim());
    };
    this.rec = rec;
    this.listening = true;
    this.onListenChange?.(true);
    try { rec.start(); } catch { this.listening = false; this.onListenChange?.(false, 'start-failed'); }
  }

  stopListening() { this.rec?.stop(); }

  // ---------- speaking ----------
  speakNow(text) {
    if (!this.canSpeak) return;
    const clean = toSpeech(text);
    if (!clean) return;
    const u = new SpeechSynthesisUtterance(clean);
    const v = this.voices().find((x) => x.voiceURI === this.voiceURI);
    if (v) { u.voice = v; u.lang = v.lang; }
    u.rate = this.rate;
    u.onstart = () => { if (!this.speaking) { this.speaking = true; this.onSpeakChange?.(true); } };
    u.onboundary = () => this.onBoundary?.();
    const done = () => {
      this.queue = Math.max(0, this.queue - 1);
      if (this.queue === 0 && this.speaking) { this.speaking = false; this.onSpeakChange?.(false); }
    };
    u.onend = done;
    u.onerror = done;
    this.queue++;
    speechSynthesis.speak(u);
  }

  // Feed growing assistant text; speaks each sentence as soon as it is complete.
  feed(text, final) {
    if (!text.startsWith(this.segment.slice(0, this.spokenTo))) { this.segment = ''; this.spokenTo = 0; }
    this.segment = text;
    const pending = text.slice(this.spokenTo);
    let cut = -1;
    const re = /[.!?…:](?=\s|$)|\n/g;
    let m;
    while ((m = re.exec(pending))) {
      // Don't split inside a fenced code block that's still open.
      if ((text.slice(0, this.spokenTo + m.index).match(/```/g) || []).length % 2) continue;
      cut = m.index + m[0].length;
    }
    if (final) cut = pending.length;
    if (cut > 0) {
      const chunk = pending.slice(0, cut);
      this.spokenTo += cut;
      if (chunk.trim().length > 1) this.speakNow(chunk);
    }
    if (final) { this.segment = ''; this.spokenTo = 0; }
  }

  cancelSpeech() {
    if (!this.canSpeak) return;
    this.queue = 0;
    this.segment = '';
    this.spokenTo = 0;
    speechSynthesis.cancel();
    if (this.speaking) { this.speaking = false; this.onSpeakChange?.(false); }
  }
}
