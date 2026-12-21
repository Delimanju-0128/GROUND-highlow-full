// WebAudio SFX synthesizer for GROUND 하이로우 v1.4
// Default ON, unlocked automatically on first user gesture.

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
  }

  unlock() {
    if (this.muted) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  toggleMute() {
    this.muted = !this.muted;
    return this.muted;
  }

  tone(freq, duration = 0.12, type = 'triangle', gainVal = 0.14, delay = 0, endFreq = null) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;
    const now = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== null) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
    }
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainVal, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  noise(duration = 0.2, gainVal = 0.14, delay = 0) {
    if (this.muted) return;
    this.unlock();
    if (!this.ctx) return;
    const now = this.ctx.currentTime + delay;
    const bufferSize = Math.floor(this.ctx.sampleRate * duration);
    const buffer = this.ctx.createBuffer(1, bufferSize, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) data[i] = Math.random() * 2 - 1;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    src.connect(gain);
    gain.connect(this.ctx.destination);
    src.start(now);
  }

  playCardFlip() {
    this.noise(0.06, 0.08);
    this.tone(360, 0.07, 'triangle', 0.08, 0, 520);
  }

  playWin(isJackpot = false) {
    if (isJackpot) {
      const notes = [523.25, 659.25, 783.99, 1046.5, 1318.5];
      notes.forEach((n, i) => this.tone(n, 0.22, 'triangle', 0.16, i * 0.06));
      return;
    }
    this.tone(523.25, 0.11, 'triangle', 0.14, 0);
    this.tone(659.25, 0.15, 'triangle', 0.15, 0.07);
  }

  playLose() {
    this.tone(240, 0.16, 'sawtooth', 0.12, 0, 140);
    this.tone(160, 0.22, 'sawtooth', 0.1, 0.12, 95);
  }

  playPush() {
    this.tone(420, 0.09, 'sine', 0.1, 0);
    this.tone(420, 0.09, 'sine', 0.1, 0.1);
  }

  playCashOut() {
    // Mechanical safe wheel + golden coin cascade
    this.tone(220, 0.1, 'square', 0.08, 0, 320);
    this.tone(880, 0.12, 'sine', 0.14, 0.1);
    this.tone(1174.66, 0.15, 'sine', 0.15, 0.18);
    this.tone(1567.98, 0.24, 'triangle', 0.16, 0.26);
  }

  playTimerWarn() {
    this.tone(880, 0.08, 'square', 0.09, 0);
  }

  playStoreOpen() {
    this.tone(330, 0.09, 'triangle', 0.12, 0);
    this.tone(494, 0.12, 'triangle', 0.13, 0.09);
    this.tone(659, 0.18, 'triangle', 0.13, 0.18);
  }

  playBuy() {
    this.tone(740, 0.08, 'sine', 0.13, 0);
    this.tone(988, 0.16, 'sine', 0.15, 0.07);
  }

  playItem(itemId, details = {}) {
    if (itemId === 'ice') {
      this.noise(0.16, 0.12);
      this.tone(1600, 0.2, 'sine', 0.13, 0.05, 900);
      this.tone(2100, 0.25, 'triangle', 0.1, 0.12, 1300);
    } else if (itemId === 'battery') {
      this.tone(260, 0.1, 'sawtooth', 0.11, 0, 720);
      this.tone(720, 0.2, 'triangle', 0.15, 0.11, 1280);
    } else if (itemId === 'dynamite') {
      if (details.exploded) {
        this.noise(0.55, 0.26, 0.12);
        this.tone(120, 0.45, 'sawtooth', 0.2, 0.12, 35);
      } else {
        this.noise(0.25, 0.09, 0);
        this.tone(620, 0.14, 'sine', 0.09, 0.2, 300);
      }
    } else if (itemId === 'black_dice') {
      [0, 0.08, 0.16, 0.26].forEach((d, i) => this.tone(260 + i * 95, 0.07, 'triangle', 0.12, d));
      this.tone(784, 0.22, 'triangle', 0.15, 0.36);
    } else if (itemId === 'old_phone') {
      this.tone(940, 0.08, 'square', 0.09, 0);
      this.tone(1180, 0.08, 'square', 0.09, 0.11);
      this.tone(940, 0.14, 'square', 0.08, 0.22);
    } else if (itemId === 'gold_chip') {
      this.tone(1320, 0.14, 'sine', 0.15, 0);
      this.tone(1760, 0.22, 'triangle', 0.14, 0.08);
    } else if (itemId === 'rusty_coin') {
      this.tone(1050, 0.12, 'sine', 0.12, 0, 1520);
      if (details.face === 'HEADS') {
        this.tone(784, 0.18, 'triangle', 0.15, 0.22);
        this.tone(1046, 0.25, 'triangle', 0.15, 0.34);
      } else {
        this.tone(220, 0.28, 'sawtooth', 0.12, 0.22, 110);
      }
    } else if (itemId === 'lottery') {
      this.noise(0.22, 0.09, 0);
      [523, 659, 784, 1046, 1318].forEach((f, i) => this.tone(f, 0.18, 'triangle', 0.14, 0.25 + i * 0.07));
    }
  }

  playJoker() {
    this.tone(311, 0.18, 'sawtooth', 0.16, 0, 220);
    this.tone(293, 0.18, 'sawtooth', 0.16, 0.18, 196);
    this.tone(277, 0.35, 'sawtooth', 0.18, 0.36, 98);
    this.noise(0.35, 0.18, 0.32);
  }
}

export const sound = new SoundEngine();
