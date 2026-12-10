/* NOC Agent arcade: three canvas games plus Packet Duel, with generated art and no external dependencies.
 *
 * The page's CSP allows only this origin's scripts, styles and images, so the games are drawn in code
 * and the duel's art is served from art/ under this folder: no fonts or audio files. Effects and an
 * original cyberpunk music loop are synthesised with WebAudio after the first user gesture.
 * Scores go to the hub (`POST /api/v1/arcade/score`) and each ladder keeps one best run per person;
 * the duel is drawn by server/ui/duel.js from a match the hub owns.
 *
 * app.js calls Arcade.start(root, submit, api, toast) when the view opens and Arcade.stop() when it
 * leaves, so a game never keeps running, or keeps a tab awake, behind another view. One game is in
 * front at a time; the tab bar switches panes without leaving the arcade.
 */
(function () {
  'use strict';

  const W = 1280;
  const H = 720;
  const ROUND_MS = 60000;
  const C = {
    bg0: '#05070c', bg1: '#0a1220',
    grid: 'rgba(255,255,255,0.045)',
    text: '#e9eef6', dim: '#8592a6', faint: 'rgba(255,255,255,0.10)',
    accent: '#4fd6c0', green: '#46d39a', warn: '#f2b455', bad: '#ff6f6f',
    violet: '#c58cff', blue: '#7aa2ff', white: '#ffffff',
  };
  const GAME_INFO = {
    splicer: {
      name: 'Fiber Splicer',
      blurb: 'Time the splice on three live strands. Perfect timing builds a combo; a missed strand costs a jaw, and holding a key on an empty lane burns the head.',
      keys: '1 2 3 splice · click or tap a lane · hold = burn',
      duration: '60-second shift',
      brief: {
        goal: 'Splice three live strands before they fall past the head. A clean splice scores; a strand that slips out costs one of your three jaws.',
        controls: ['1 / 2 / 3 — close the jaw on that lane', 'Click or tap a lane — the same as its key', 'A held key on an empty lane burns the head, so tap, do not lean'],
        score: ['Perfect timing near the slit scores 18; a normal splice scores 11', 'Every splice raises the combo, up to ×9; a miss resets it', 'A broken strand is −8 and one jaw. Three jaws gone ends the shift'],
        tip: 'Watch the white pulse travelling down a strand: it reaches the slit a beat before the connector does.',
        input: 'keys 1-3 · pointer',
      },
    },
    tuner: {
      name: 'Spectrum Tuner',
      blurb: 'Fly the carrier through the locked bands. Every gate is a clean lock; clipping a mask or the noise floor drops a packet.',
      keys: 'Space / ↑ / W / click to lift · stay in the band',
      duration: 'until the signal dies',
      brief: {
        goal: 'Fly the carrier through the locked bands. Clipping a mask or the noise floor drops a packet and costs a life.',
        controls: ['Space / ↑ / W / Enter — lift the carrier', 'Click or tap the screen — lift', 'Stay inside each band as it slides toward you'],
        score: ['A gate scores 12; threading its middle scores 22', 'Every gate raises the combo, up to ×9', 'Three lost packets end the run. Speed rises and the bands narrow'],
        tip: 'Short taps give control. Aim for the centre of the band, not its edge.',
        input: 'space · pointer',
      },
    },
    fade: {
      name: 'Rain Fade Defender',
      blurb: 'A storm cell is falling on the towers. Launch evaporation bursts from the ground stations, hold the sites, and keep the links up.',
      keys: 'Click to fire · 1 2 3 pick a battery · arrows aim · Space fires',
      duration: 'until the last site falls',
      brief: {
        goal: 'A storm cell is falling on the towers. Fire evaporation bursts from the ground stations and keep every link alive.',
        controls: ['Click / tap — fire at the pointer', '1 / 2 / 3 — pick a battery', 'Arrow keys aim · Space fires'],
        score: ['Every intercepted drop scores; a cleared wave pays a bonus', 'A hit on a site costs link integrity', 'Losing every site ends the run'],
        tip: 'Batteries share the sky. Switch to the fullest one between waves, not during one.',
        input: 'pointer · keys',
      },
    },
    duel: {
      name: 'Packet Duel',
      blurb: 'Keep your signal alive and break the other side’s. Play cards, then end your turn.',
      keys: 'click a card to play it · End turn when you are done · F fullscreen',
      duration: 'one game · about 3 minutes',
      brief: {
        goal: 'Your signal starts at 20. Play cards to hit the other side and protect your signal. If a signal reaches 0, that side loses.',
        controls: [
          'Click a card to play it. Each card costs energy.',
          'You get 3 energy each turn. Cards cost 0, 1 or 2.',
          'Press End turn to draw 2 cards and refill your energy.',
          'Play the bot, or share a 4-letter code to play a friend.',
        ],
        score: [
          '1 point for each damage you deal.',
          '4 points for each signal you have left.',
          'Win the game for 50 more points.',
          'Shield blocks damage, then drops by 3 at the start of your turn.',
          'After 24 turns, the higher signal wins.',
        ],
        tip: 'TRACE goes through shield. THROTTLE gives 5 shield. FLOOD hits hard but hurts you too.',
        input: '1 or 2 players',
      },
    },
  };
  const LANES = [
    { color: '#4fd6c0', glow: 'rgba(79,214,192,0.55)', label: '1' },
    { color: '#f2b455', glow: 'rgba(242,180,85,0.55)', label: '2' },
    { color: '#c58cff', glow: 'rgba(197,140,255,0.55)', label: '3' },
  ];

  let root = null;
  let canvas = null;
  let ctx = null;
  let overlay = null;
  let submitScore = null;
  let boardData = null;
  let active = 'splicer';
  let game = null;
  let raf = null;
  let lastTs = 0;
  let bound = false;

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- sound
  const SFX_KEY = 'noc.arcade.sfx';
  const MUSIC_KEY = 'noc.arcade.music';
  const LEGACY_SOUND_KEY = 'noc.arcade.sound';

  // Everything audible here is synthesized in the browser: oscillators, filtered noise and envelopes.
  // No recordings, samples or third-party tracks are loaded, so the arcade's soundtrack is original
  // and ships under the same licence as this file. Music and effects have separate buses and switches.
  const MUSIC_MOODS = {
    lobby: { bpm: 88, cutoff: 1200, arp: 0.7 },
    splicer: { bpm: 102, cutoff: 1600, arp: 1 },
    tuner: { bpm: 112, cutoff: 1900, arp: 1.15 },
    fade: { bpm: 96, cutoff: 1400, arp: 0.9 },
    duel: { bpm: 92, cutoff: 1300, arp: 0.85 },
    hall: { bpm: 84, cutoff: 1000, arp: 0.6 },
  };
  // A four-bar D-minor turn: sustained pads, a walking sub and a delayed arpeggio. Original composition,
  // deliberately sparse enough to sit under the effects rather than compete with them.
  const PROGRESSION = [
    { bass: 38, notes: [62, 65, 69] }, // Dm
    { bass: 34, notes: [58, 62, 65] }, // Bb
    { bass: 31, notes: [55, 58, 62] }, // Gm
    { bass: 33, notes: [57, 61, 64] }, // A
  ];
  const ARP_PATTERN = [0, -1, 1, -1, 2, 1, -1, 2, 0, -1, 2, 1, -1, 2, -1, 1];
  const noteHz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

  const Sound = {
    ac: null,
    master: null,
    sfxBus: null,
    musicBus: null,
    sfxOn: true,
    musicOn: true,
    mood: 'lobby',
    musicStep: 0,
    musicNext: 0,
    musicTimer: null,
    musicWanted: false,
    init() {
      if (this.ac) {
        if (this.ac.state === 'suspended') this.ac.resume().catch(() => {});
        return;
      }
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      try {
        this.ac = new AC();
        this.master = this.ac.createGain();
        this.master.gain.value = 0.26;
        this.master.connect(this.ac.destination);
        this.sfxBus = this.ac.createGain();
        this.sfxBus.gain.value = 1;
        this.sfxBus.connect(this.master);
        this.musicBus = this.ac.createGain();
        this.musicBus.gain.value = 0.0001;
        this.musicBus.connect(this.master);
      } catch (_) { this.ac = null; }
    },
    resume() {
      if (this.ac && this.ac.state === 'suspended') this.ac.resume().catch(() => {});
    },
    unlock() {
      this.init();
      this.resume();
      if (this.musicOn) this.startMusic();
    },
    tone(from, to, dur, { type = 'sine', vol = 0.5, delay = 0 } = {}) {
      if (!this.sfxOn || !this.ac || !this.sfxBus) return;
      const ac = this.ac;
      const t0 = ac.currentTime + delay;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, from), t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + Math.min(0.02, dur / 3));
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    },
    noise(dur, { vol = 0.4, cutoff = 900, delay = 0, type = 'lowpass' } = {}) {
      if (!this.sfxOn || !this.ac || !this.sfxBus) return;
      const ac = this.ac;
      const t0 = ac.currentTime + delay;
      const frames = Math.max(1, Math.floor(ac.sampleRate * dur));
      const buffer = ac.createBuffer(1, frames, ac.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < frames; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
      const src = ac.createBufferSource();
      src.buffer = buffer;
      const filter = ac.createBiquadFilter();
      filter.type = type;
      filter.frequency.setValueAtTime(cutoff, t0);
      filter.frequency.exponentialRampToValueAtTime(Math.max(80, cutoff * 0.25), t0 + dur);
      const gain = ac.createGain();
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxBus);
      src.start(t0);
    },
    splice() { this.tone(620, 1180, 0.12, { type: 'triangle', vol: 0.35 }); this.noise(0.08, { vol: 0.10, cutoff: 3800, type: 'highpass' }); },
    miss() { this.tone(190, 60, 0.22, { type: 'sawtooth', vol: 0.30 }); this.noise(0.18, { vol: 0.18, cutoff: 700 }); },
    burn() { this.tone(140, 50, 0.3, { type: 'square', vol: 0.24 }); this.noise(0.26, { vol: 0.22, cutoff: 500 }); },
    flap() { this.tone(380, 760, 0.09, { type: 'triangle', vol: 0.22 }); },
    lock() { this.tone(880, 1320, 0.09, { type: 'sine', vol: 0.24 }); this.tone(1320, 1760, 0.08, { type: 'sine', vol: 0.12, delay: 0.06 }); },
    crash() { this.noise(0.46, { vol: 0.45, cutoff: 1400 }); this.tone(140, 36, 0.42, { type: 'sawtooth', vol: 0.30 }); },
    launch() { this.tone(220, 980, 0.22, { type: 'square', vol: 0.16 }); },
    boom() { this.noise(0.55, { vol: 0.5, cutoff: 800 }); this.tone(90, 28, 0.5, { type: 'sine', vol: 0.45 }); },
    alarm() { this.tone(560, 440, 0.22, { type: 'square', vol: 0.14 }); this.tone(440, 560, 0.24, { type: 'square', vol: 0.12, delay: 0.26 }); },
    wave() { [523, 659, 784, 1047].forEach((f, i) => this.tone(f, f, 0.12, { type: 'triangle', vol: 0.18, delay: i * 0.07 })); },
    over() { [392, 330, 262, 196].forEach((f, i) => this.tone(f, f * 0.9, 0.24, { type: 'sawtooth', vol: 0.16, delay: i * 0.13 })); },
    duelOpen() { [330, 440, 660].forEach((f, i) => this.tone(f, f, 0.16, { type: 'triangle', vol: 0.16, delay: i * 0.08 })); },
    duelJoin() { [440, 554, 660, 880].forEach((f, i) => this.tone(f, f, 0.11, { type: 'triangle', vol: 0.15, delay: i * 0.07 })); },
    duelCard() { this.tone(520, 760, 0.07, { type: 'triangle', vol: 0.16 }); },
    duelHit() { this.tone(180, 60, 0.16, { type: 'square', vol: 0.2 }); this.noise(0.12, { vol: 0.14, cutoff: 2400, type: 'highpass' }); },
    duelHurt() { this.tone(120, 40, 0.26, { type: 'sawtooth', vol: 0.22 }); this.noise(0.26, { vol: 0.18, cutoff: 600 }); },
    duelShield() { this.tone(300, 900, 0.12, { type: 'sine', vol: 0.16 }); },
    duelTurn() { this.tone(620, 620, 0.08, { type: 'triangle', vol: 0.11 }); this.tone(820, 820, 0.09, { type: 'triangle', vol: 0.09, delay: 0.09 }); },
    duelWin() { [523, 659, 784, 1047].forEach((f, i) => this.tone(f, f, 0.14, { type: 'triangle', vol: 0.2, delay: i * 0.1 })); },
    duelLose() { [392, 330, 262, 196].forEach((f, i) => this.tone(f, f * 0.95, 0.2, { type: 'sawtooth', vol: 0.15, delay: i * 0.12 })); },
    duelBotThink() { this.tone(196, 220, 0.06, { type: 'square', vol: 0.05 }); this.tone(294, 330, 0.05, { type: 'square', vol: 0.04, delay: 0.12 }); },
    duelAck() { this.tone(660, 990, 0.09, { type: 'triangle', vol: 0.16 }); this.tone(1320, 1320, 0.06, { type: 'sine', vol: 0.08, delay: 0.08 }); },
    duelNak() { this.tone(220, 90, 0.16, { type: 'square', vol: 0.16 }); this.noise(0.1, { vol: 0.1, cutoff: 3200, type: 'highpass' }); },
    duelReroute() { [392, 523, 659, 880].forEach((f, i) => this.tone(f, f * 1.02, 0.08, { type: 'sine', vol: 0.1, delay: i * 0.05 })); },
    duelPing() { this.tone(1180, 1480, 0.05, { type: 'sine', vol: 0.13 }); },
    duelFlood() { this.noise(0.42, { vol: 0.18, cutoff: 900 }); this.tone(120, 46, 0.34, { type: 'sawtooth', vol: 0.16 }); },
    duelTrace() { this.tone(1800, 320, 0.2, { type: 'sawtooth', vol: 0.13 }); this.tone(880, 440, 0.18, { type: 'sine', vol: 0.08, delay: 0.03 }); },

    // ------------------------------------------------------------ music
    setMood(id) {
      if (MUSIC_MOODS[id]) this.mood = id;
    },
    /** Start the loop after a user gesture; safe to call on every tab click. */
    startMusic() {
      this.init();
      if (!this.ac || !this.musicOn) return;
      this.musicWanted = true;
      if (this.musicTimer) { this.resume(); return; }
      const begin = () => {
        if (!this.musicWanted || !this.musicOn || !this.ac || this.musicTimer) return;
        this.musicStep = 0;
        this.musicNext = this.ac.currentTime + 0.08;
        const now = this.ac.currentTime;
        this.musicBus.gain.cancelScheduledValues(now);
        this.musicBus.gain.setValueAtTime(0.0001, now);
        this.musicBus.gain.exponentialRampToValueAtTime(0.55, now + 0.7);
        this.musicTimer = setInterval(() => this.scheduleMusic(), 25);
        this.scheduleMusic();
      };
      if (this.ac.state === 'suspended') this.ac.resume().then(begin).catch(() => {});
      else begin();
    },
    stopMusic() {
      this.musicWanted = false;
      if (this.musicTimer) {
        clearInterval(this.musicTimer);
        this.musicTimer = null;
      }
      if (!this.ac || !this.musicBus) return;
      const now = this.ac.currentTime;
      this.musicBus.gain.cancelScheduledValues(now);
      this.musicBus.gain.setValueAtTime(Math.max(0.0001, this.musicBus.gain.value), now);
      this.musicBus.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    },
    scheduleMusic() {
      if (!this.ac || !this.musicOn || !this.musicTimer) return;
      const mood = MUSIC_MOODS[this.mood] || MUSIC_MOODS.lobby;
      const stepSeconds = 60 / mood.bpm / 4;
      while (this.musicNext < this.ac.currentTime + 0.14) {
        this.musicStepAt(this.musicStep, this.musicNext);
        this.musicStep = (this.musicStep + 1) % 64;
        this.musicNext += stepSeconds;
      }
    },
    /** One 16th-note slice of the four-bar loop, scheduled a fraction ahead of the clock. */
    musicStepAt(step, when) {
      if (!this.musicOn || !this.ac || !this.musicBus) return;
      const mood = MUSIC_MOODS[this.mood] || MUSIC_MOODS.lobby;
      const bar = Math.floor(step / 16) % 4;
      const beat = step % 16;
      const chord = PROGRESSION[bar];
      const stepSeconds = 60 / mood.bpm / 4;

      if (beat % 4 === 0) {
        this.musicDrop(130, 42, 0.16, { vol: 0.24, when });
        this.musicNoise(0.03, { vol: 0.022, cutoff: 2600, type: 'highpass', when });
      }
      if (beat === 4 || beat === 12) {
        this.musicNoise(0.12, { vol: 0.055, cutoff: 1700, type: 'bandpass', when });
      }
      if (beat % 2 === 1) {
        this.musicNoise(0.03, { vol: 0.016, cutoff: 7200, type: 'highpass', when });
      }
      if (beat % 2 === 0) {
        const lift = beat === 6 || beat === 14 ? 7 : beat === 10 ? 12 : 0;
        this.musicVoice(noteHz(chord.bass + lift), 0.2, {
          type: 'sawtooth', vol: 0.052, cutoff: 420, when,
        });
      }
      if (beat === 0) {
        chord.notes.forEach((midi, index) => {
          this.musicVoice(noteHz(midi), stepSeconds * 15, {
            type: 'triangle', vol: 0.021, cutoff: mood.cutoff, attack: 0.45,
            detune: index % 2 ? 4 : -4, when,
          });
        });
      }
      const arp = ARP_PATTERN[beat];
      if (arp >= 0 && mood.arp > 0.55) {
        this.musicVoice(noteHz(chord.notes[arp] + 12), 0.13, {
          type: 'triangle', vol: 0.027 * mood.arp, cutoff: 2600, when,
        });
      }
      if (beat === 8 && bar % 2 === 1) {
        this.musicVoice(noteHz(chord.notes[2] + 12), 0.65, {
          type: 'sine', vol: 0.024, cutoff: 4200, when,
        });
      }
      if (step === 56) {
        this.musicNoise(1.7, { vol: 0.026, cutoff: 300, sweep: 4200, when });
      }
    },
    musicVoice(from, dur, { type = 'sawtooth', vol = 0.05, when = 0, cutoff = 1200, attack = 0.012, detune = 0 } = {}) {
      if (!this.musicOn || !this.ac || !this.musicBus) return;
      const ac = this.ac;
      const t0 = when || ac.currentTime;
      const osc = ac.createOscillator();
      const filter = ac.createBiquadFilter();
      const gain = ac.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(Math.max(20, from), t0);
      if (detune) osc.detune.setValueAtTime(detune, t0);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(cutoff, t0);
      filter.Q.value = 0.7;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + attack);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.musicBus);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    },
    musicDrop(from, to, dur, { vol = 0.2, when = 0 } = {}) {
      if (!this.musicOn || !this.ac || !this.musicBus) return;
      const ac = this.ac;
      const t0 = when || ac.currentTime;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(Math.max(20, from), t0);
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
      gain.gain.setValueAtTime(Math.max(0.0002, vol), t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(this.musicBus);
      osc.start(t0);
      osc.stop(t0 + dur + 0.02);
    },
    musicNoise(dur, { vol = 0.02, cutoff = 1000, sweep = 0, type = 'lowpass', when = 0 } = {}) {
      if (!this.musicOn || !this.ac || !this.musicBus) return;
      const ac = this.ac;
      const t0 = when || ac.currentTime;
      const frames = Math.max(1, Math.floor(ac.sampleRate * dur));
      const buffer = ac.createBuffer(1, frames, ac.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < frames; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
      const src = ac.createBufferSource();
      src.buffer = buffer;
      const filter = ac.createBiquadFilter();
      filter.type = type;
      filter.frequency.setValueAtTime(cutoff, t0);
      if (sweep) filter.frequency.exponentialRampToValueAtTime(sweep, t0 + dur);
      const gain = ac.createGain();
      gain.gain.setValueAtTime(vol, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.musicBus);
      src.start(t0);
    },
  };

  // ---------------------------------------------------------------- helpers
  function rand(min, max) { return min + Math.random() * (max - min); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function dist(x1, y1, x2, y2) { return Math.hypot(x2 - x1, y2 - y1); }
  function roundRect(g, x, y, w, h, r) {
    const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    g.beginPath();
    g.moveTo(x + radius, y);
    g.arcTo(x + w, y, x + w, y + h, radius);
    g.arcTo(x + w, y + h, x, y + h, radius);
    g.arcTo(x, y + h, x, y, radius);
    g.arcTo(x, y, x + w, y, radius);
    g.closePath();
  }
  function glow(g, color, blur) {
    g.shadowColor = color;
    g.shadowBlur = blur;
  }
  function noGlow(g) { g.shadowBlur = 0; g.shadowColor = 'transparent'; }
  function fmt(n) { return Math.round(n).toLocaleString('en-US'); }
  function viewVisible() { return root && !root.hidden && !document.hidden; }

  function spawnParticles(list, x, y, count, opts = {}) {
    for (let i = 0; i < count; i += 1) {
      const angle = opts.angle === undefined ? rand(0, Math.PI * 2) : opts.angle + rand(-(opts.spread || 0.8), opts.spread || 0.8);
      const speed = rand(opts.min || 40, opts.max || 260);
      list.push({
        x, y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: rand(opts.lifeMin || 0.25, opts.life || 0.8),
        max: opts.life || 0.8,
        size: rand(opts.sizeMin || 1.5, opts.size || 4),
        color: opts.color || C.accent,
        drag: opts.drag || 2.2,
        gravity: opts.gravity === undefined ? 240 : opts.gravity,
      });
    }
  }
  function stepParticles(list, dt) {
    for (const p of list) {
      p.life -= dt;
      p.vx -= p.vx * p.drag * dt;
      p.vy -= p.vy * p.drag * dt;
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }
    return list.filter((p) => p.life > 0);
  }
  function drawParticles(g, list) {
    for (const p of list) {
      const a = clamp(p.life / p.max, 0, 1);
      g.globalAlpha = a;
      g.fillStyle = p.color;
      g.beginPath();
      g.arc(p.x, p.y, p.size * (0.4 + a * 0.8), 0, Math.PI * 2);
      g.fill();
    }
    g.globalAlpha = 1;
  }

  function floatText(list, x, y, text, color, size = 20) {
    list.push({ x, y, text: String(text), color, size, life: 0.9, max: 0.9 });
  }
  function stepFloats(list, dt) {
    for (const f of list) { f.life -= dt; f.y -= 46 * dt; }
    return list.filter((f) => f.life > 0);
  }
  function drawFloats(g, list) {
    g.textAlign = 'center';
    for (const f of list) {
      g.globalAlpha = clamp(f.life / f.max, 0, 1);
      g.fillStyle = f.color;
      g.font = '800 ' + f.size + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
      g.fillText(f.text, f.x, f.y);
    }
    g.globalAlpha = 1;
    g.textAlign = 'left';
  }

  function hudText(g, text, x, y, { align = 'left', color = C.dim, size = 14, weight = 700 } = {}) {
    g.fillStyle = color;
    g.font = weight + ' ' + size + 'px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textAlign = align;
    g.fillText(text, x, y);
    g.textAlign = 'left';
  }

  function starfield(g, t) {
    g.fillStyle = 'rgba(255,255,255,0.55)';
    for (let i = 0; i < 46; i += 1) {
      const x = ((i * 149 + t * (7 + (i % 5))) % W);
      const y = (i * 93) % (H * 0.7);
      const a = 0.06 + ((i * 37) % 10) / 35;
      g.globalAlpha = a;
      g.fillRect(x, y, 1.6, 1.6);
    }
    g.globalAlpha = 1;
  }

  // ================================================================ Fiber Splicer
  function createSplicer() {
    const laneX = [W * 0.20, W * 0.50, W * 0.80];
    const slitY = H - 158;
    const zoneTop = slitY - 78;
    const zoneBottom = slitY + 48;
    const g = {
      id: 'splicer', unit: 'splices', score: 0, time: 0, combo: 0, bestCombo: 0,
      integrity: 3, over: false, shake: 0, flash: 0, strands: [], parts: [], floats: [],
      held: [null, null, null], spawnIn: 0.9, spliced: 0, missed: 0, burns: 0,
      laneX, slitY, zoneTop, zoneBottom, perfectFlash: 0, jaw: [0, 0, 0],
    };

    function spawn() {
      let lane = Math.floor(rand(0, 3));
      for (let i = 0; i < 3; i += 1) {
        const blocked = g.strands.some((s) => s.lane === lane && s.y < 220);
        if (!blocked) break;
        lane = (lane + 1) % 3;
      }
      g.strands.push({
        lane, y: -150, speed: 300 + g.time * 3.4 + rand(-18, 28),
        color: LANES[lane].color, state: 'fall', phase: rand(0, Math.PI * 2), anim: 0,
      });
    }

    function inZone(s) { return s.state === 'fall' && s.lane >= 0 && s.y >= zoneTop - 30 && s.y <= zoneBottom + 26; }
    function strandInZone(lane) { return g.strands.find((s) => s.lane === lane && inZone(s)); }

    function splice(lane) {
      const hit = strandInZone(lane);
      if (!hit) {
        // A press on an empty lane is a miss; holding it down is worse (handled in update).
        g.combo = 0;
        g.score = Math.max(0, g.score - 3);
        g.shake = 3;
        floatText(g.floats, laneX[lane], g.slitY - 30, 'MISS', C.bad, 18);
        spawnParticles(g.parts, laneX[lane], g.slitY, 8, { color: C.bad, min: 50, max: 170, life: 0.35, gravity: 420 });
        Sound.miss();
        return;
      }
      const perfect = Math.abs(hit.y - slitY) <= 26;
      g.combo = Math.min(9, g.combo + 1);
      g.bestCombo = Math.max(g.bestCombo, g.combo);
      const points = (perfect ? 18 : 11) * g.combo;
      g.score += points;
      g.spliced += 1;
      hit.state = 'spliced';
      hit.anim = 0;
      g.jaw[lane] = 1;
      g.perfectFlash = perfect ? 0.35 : 0;
      floatText(g.floats, laneX[lane] + 18, slitY - 44, (perfect ? 'PERFECT +' : '+') + points,
        perfect ? C.warn : C.accent, perfect ? 24 : 20);
      spawnParticles(g.parts, laneX[lane], slitY, perfect ? 26 : 16, {
        color: perfect ? C.warn : C.accent, angle: -Math.PI / 2, spread: 1.4,
        min: 70, max: 300, life: 0.55, gravity: 420, size: 2.8,
      });
      Sound.splice();
    }

    function burn(lane, holding) {
      g.combo = 0;
      g.score = Math.max(0, g.score - (holding ? 9 : 5));
      g.burns += 1;
      g.shake = holding ? 7 : 4;
      g.flash = Math.max(g.flash, 0.18);
      floatText(g.floats, laneX[lane], g.slitY - 64, holding ? 'ARC BURN' : 'NO STRAND', C.bad, 17);
      spawnParticles(g.parts, laneX[lane], g.slitY - 4, 18, {
        color: C.bad, angle: -Math.PI / 2, spread: 1.7, min: 60, max: 300,
        life: 0.6, gravity: 520, size: 3.2,
      });
      Sound.burn();
    }

    function breakStrand(s) {
      s.state = 'broken';
      s.anim = 0;
      g.combo = 0;
      g.score = Math.max(0, g.score - 8);
      g.integrity -= 1;
      g.missed += 1;
      g.shake = 10;
      g.flash = 0.22;
      spawnParticles(g.parts, laneX[s.lane], g.zoneBottom, 24, {
        color: C.bad, min: 70, max: 340, life: 0.7, gravity: 640, size: 3,
      });
      floatText(g.floats, laneX[s.lane], g.zoneBottom - 20, 'STRAND BROKE', C.bad, 18);
      Sound.miss();
      if (g.integrity <= 0) end('All three jaws are gone');
    }

    g.onKey = (event) => {
      const lane = ['1', '2', '3'].indexOf(event.key);
      if (lane < 0) return false;
      if (event.repeat) return true;
      splice(lane);
      if (strandInZone(lane)) g.held[lane] = null;
      else g.held[lane] = { since: g.time, last: g.time };
      return true;
    };
    g.onKeyUp = (event) => {
      const lane = ['1', '2', '3'].indexOf(event.key);
      if (lane >= 0) { g.held[lane] = null; return true; }
      return false;
    };
    g.onPointer = (point, type) => {
      if (type !== 'down') return false;
      const lane = point.x < W / 3 ? 0 : point.x < (W * 2) / 3 ? 1 : 2;
      splice(lane);
      if (strandInZone(lane)) g.held[lane] = null;
      else g.held[lane] = { since: g.time, last: g.time };
      return true;
    };
    g.onPointerUp = () => { g.held = [null, null, null]; };

    g.update = (dt) => {
      g.time += dt;
      if (g.time * 1000 >= ROUND_MS) { end('Shift complete'); return; }
      g.spawnIn -= dt;
      if (g.spawnIn <= 0) {
        spawn();
        g.spawnIn = clamp(1.02 - g.time * 0.0085, 0.46, 1.02);
      }
      for (const s of g.strands) {
        if (s.state === 'fall') {
          s.y += s.speed * dt;
          if (s.y > zoneBottom + 30) breakStrand(s);
        } else {
          s.anim += dt;
          if (s.anim > 0.55) s.dead = true;
        }
      }
      // Holding a key over an empty lane is not free: every half second it burns the head.
      for (let lane = 0; lane < 3; lane += 1) {
        const held = g.held[lane];
        if (!held) continue;
        if (strandInZone(lane)) { held.last = g.time; held.since = g.time; continue; }
        if (g.time - held.since > 0.28 && g.time - held.last > 0.5) {
          burn(lane, true);
          held.last = g.time;
        }
      }
      g.strands = g.strands.filter((s) => !s.dead);
      g.parts = stepParticles(g.parts, dt);
      g.floats = stepFloats(g.floats, dt);
      g.shake = Math.max(0, g.shake - dt * 28);
      g.flash = Math.max(0, g.flash - dt * 1.6);
      g.perfectFlash = Math.max(0, g.perfectFlash - dt);
      for (let i = 0; i < 3; i += 1) g.jaw[i] = Math.max(0, g.jaw[i] - dt * 3.4);
    };

    function drawBackground() {
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, '#05080f');
      grad.addColorStop(0.55, '#07121a');
      grad.addColorStop(1, '#04070c');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
      const glowGrad = ctx.createRadialGradient(W / 2, H - 30, 20, W / 2, H - 30, H * 0.9);
      glowGrad.addColorStop(0, 'rgba(79,214,192,0.10)');
      glowGrad.addColorStop(1, 'rgba(79,214,192,0)');
      ctx.fillStyle = glowGrad;
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(255,255,255,0.035)';
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 64) {
        ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke();
      }
      for (let y = 0; y < H; y += 64) {
        ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke();
      }
      for (let i = 0; i < 3; i += 1) {
        ctx.fillStyle = 'rgba(255,255,255,0.022)';
        ctx.fillRect(laneX[i] - 96, 0, 192, H);
      }
    }

    g.draw = () => {
      drawBackground();
      ctx.save();
      // zone
      const zoneGrad = ctx.createLinearGradient(0, zoneTop, 0, zoneBottom);
      zoneGrad.addColorStop(0, 'rgba(79,214,192,0.02)');
      zoneGrad.addColorStop(0.5, 'rgba(79,214,192,0.16)');
      zoneGrad.addColorStop(1, 'rgba(79,214,192,0.02)');
      ctx.fillStyle = zoneGrad;
      ctx.fillRect(0, zoneTop, W, zoneBottom - zoneTop);
      ctx.strokeStyle = 'rgba(79,214,192,0.55)';
      ctx.lineWidth = 2;
      ctx.setLineDash([12, 10]);
      ctx.beginPath(); ctx.moveTo(0, slitY); ctx.lineTo(W, slitY); ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.strokeRect(0.5, zoneTop + 0.5, W - 1, zoneBottom - zoneTop - 1);

      // fibers
      for (const s of g.strands) {
        const x = laneX[s.lane];
        const color = LANES[s.lane].color;
        const tip = s.state === 'fall' ? s.y : slitY + (s.state === 'broken' ? 40 * s.anim : 0);
        const top = Math.max(-160, tip - 190);
        const wobble = Math.sin(g.time * 5 + s.phase) * 3;
        ctx.save();
        glow(ctx, color, 18);
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.22;
        ctx.lineWidth = 14;
        ctx.beginPath(); ctx.moveTo(x + wobble, top); ctx.lineTo(x + wobble, tip); ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.lineWidth = 5;
        ctx.strokeStyle = color;
        ctx.beginPath(); ctx.moveTo(x + wobble, top); ctx.lineTo(x + wobble, tip); ctx.stroke();
        noGlow(ctx);
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.moveTo(x + wobble, top); ctx.lineTo(x + wobble, tip); ctx.stroke();
        // jacket rings and a pulse travelling toward the slit
        ctx.strokeStyle = 'rgba(0,0,0,0.45)';
        ctx.lineWidth = 2;
        for (let y = top + 26; y < tip - 8; y += 30) {
          ctx.beginPath(); ctx.moveTo(x + wobble - 7, y); ctx.lineTo(x + wobble + 7, y); ctx.stroke();
        }
        const pulse = ((g.time * 240 + s.phase * 90) % 190);
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.beginPath(); ctx.arc(x + wobble, Math.max(top, tip - 12 - pulse), 2.2, 0, Math.PI * 2); ctx.fill();
        // connector
        ctx.fillStyle = color;
        roundRect(ctx, x + wobble - 10, tip - 16, 20, 22, 5);
        ctx.fill();
        ctx.strokeStyle = 'rgba(0,0,0,0.5)';
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.fillRect(x + wobble - 6, tip - 12, 12, 2);
        ctx.restore();

        if (s.state === 'spliced') {
          const a = 1 - clamp(s.anim / 0.55, 0, 1);
          ctx.save();
          glow(ctx, C.accent, 28);
          ctx.strokeStyle = 'rgba(79,214,192,' + (0.85 * a) + ')';
          ctx.lineWidth = 3;
          ctx.beginPath(); ctx.arc(x, slitY, 22 + 46 * s.anim, 0, Math.PI * 2); ctx.stroke();
          noGlow(ctx);
          ctx.fillStyle = 'rgba(255,255,255,' + (0.9 * a) + ')';
          ctx.beginPath(); ctx.arc(x, slitY, 8 * a, 0, Math.PI * 2); ctx.fill();
          ctx.restore();
        } else if (s.state === 'broken') {
          const a = 1 - clamp(s.anim / 0.55, 0, 1);
          ctx.save();
          ctx.strokeStyle = 'rgba(255,111,111,' + (0.9 * a) + ')';
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.moveTo(x - 26 * s.anim, slitY + 10 + 36 * s.anim);
          ctx.lineTo(x, slitY + 2);
          ctx.lineTo(x + 22 * s.anim, slitY + 30 + 30 * s.anim);
          ctx.stroke();
          ctx.restore();
        }
      }

      // splice head
      const headY = slitY + 34;
      const headGrad = ctx.createLinearGradient(0, headY, 0, H);
      headGrad.addColorStop(0, '#1b2433');
      headGrad.addColorStop(1, '#0a1018');
      ctx.fillStyle = headGrad;
      roundRect(ctx, W * 0.07, headY, W * 0.86, H - headY, 18);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.10)';
      ctx.lineWidth = 1;
      ctx.stroke();
      for (let i = 0; i < 3; i += 1) {
        const x = laneX[i];
        const open = 8 + g.jaw[i] * 12;
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(x - 34, headY + 10);
        ctx.lineTo(x - 34 + open, headY + 54);
        ctx.moveTo(x + 34, headY + 10);
        ctx.lineTo(x + 34 - open, headY + 54);
        ctx.stroke();
        glow(ctx, LANES[i].color, 20);
        ctx.fillStyle = LANES[i].color;
        ctx.beginPath();
        ctx.arc(x, headY + 16, 5 + g.jaw[i] * 3, 0, Math.PI * 2);
        ctx.fill();
        noGlow(ctx);
      }
      ctx.fillStyle = 'rgba(255,255,255,0.05)';
      ctx.fillRect(W * 0.07, headY + 4, W * 0.86, 2);

      drawParticles(ctx, g.parts);
      drawFloats(ctx, g.floats);

      // HUD
      hudText(ctx, 'SCORE ' + fmt(g.score), 28, 40, { color: C.text, size: 22, weight: 800 });
      hudText(ctx, 'COMBO x' + Math.max(1, g.combo), 28, 66, { color: g.combo > 1 ? C.accent : C.dim, size: 14 });
      hudText(ctx, 'INTEGRITY', W - 230, 40, { align: 'right', size: 12 });
      for (let i = 0; i < 3; i += 1) {
        const x = W - 210 + i * 26;
        ctx.fillStyle = i < g.integrity ? C.green : 'rgba(255,255,255,0.12)';
        glow(ctx, i < g.integrity ? C.green : 'transparent', i < g.integrity ? 14 : 0);
        roundRect(ctx, x, 48, 18, 8, 4); ctx.fill();
        noGlow(ctx);
      }
      const left = Math.max(0, Math.ceil((ROUND_MS - g.time * 1000) / 1000));
      hudText(ctx, left + 's', W - 28, 40, { align: 'right', color: left <= 10 ? C.warn : C.text, size: 22, weight: 800 });
      hudText(ctx, 'SHIFT TIMER', W - 28, 62, { align: 'right', size: 11 });
      // timer bar
      ctx.fillStyle = 'rgba(255,255,255,0.08)';
      roundRect(ctx, 28, H - 26, W - 56, 6, 3); ctx.fill();
      ctx.fillStyle = left <= 10 ? C.warn : C.accent;
      roundRect(ctx, 28, H - 26, (W - 56) * Math.min(1, (g.time * 1000) / ROUND_MS), 6, 3); ctx.fill();
      ctx.restore();

      if (g.flash > 0) {
        ctx.fillStyle = 'rgba(255,80,80,' + (g.flash * 0.35) + ')';
        ctx.fillRect(0, 0, W, H);
      }
      if (g.perfectFlash > 0) {
        ctx.fillStyle = 'rgba(255,210,110,' + (g.perfectFlash * 0.18) + ')';
        ctx.fillRect(0, 0, W, H);
      }
    };
    return g;
  }

  // =============================================================== Spectrum Tuner
  function createTuner() {
    const g = {
      id: 'tuner', unit: 'locks', score: 0, time: 0, lives: 3, combo: 0, over: false,
      shake: 0, flash: 0, bird: { x: 300, y: H / 2, v: 0, rot: 0 }, gates: [], trail: [],
      parts: [], floats: [], invuln: 0, spawned: 0, speed: 250, gapH: 236, crashing: 0, bestCombo: 0,
    };
    const BIRD_R = 19;
    const GATE_W = 96;

    function resetBird() {
      g.bird.x = 300;
      g.bird.y = H / 2;
      g.bird.v = 0;
      g.bird.rot = 0;
      g.invuln = 1.15;
      g.trail = [];
    }

    function flap() {
      if (g.over) return false;
      g.bird.v = -660;
      spawnParticles(g.parts, g.bird.x - 12, g.bird.y + 8, 5, {
        color: C.accent, angle: Math.PI * 0.75, spread: 0.6, min: 30, max: 110, life: 0.35, gravity: 120, size: 2,
      });
      Sound.flap();
      return true;
    }

    function crash() {
      if (g.invuln > 0) return;
      g.lives -= 1;
      g.combo = 0;
      g.shake = 14;
      g.flash = 0.24;
      g.crashing = 0.4;
      spawnParticles(g.parts, g.bird.x, g.bird.y, 34, {
        color: C.bad, min: 60, max: 420, life: 0.8, gravity: 620, size: 3.4,
      });
      floatText(g.floats, g.bird.x, g.bird.y - 26, 'PACKET LOST', C.bad, 22);
      Sound.crash();
      if (g.lives <= 0) { end('Signal lost'); return; }
      resetBird();
    }

    function addGate() {
      const margin = 100;
      const gapY = rand(margin + g.gapH / 2, H - 120 - g.gapH / 2);
      g.gates.push({ x: W + GATE_W, y: gapY, gap: g.gapH, passed: false, hue: rand(0, 1) });
      g.spawned += 1;
    }

    g.onKey = (event) => {
      if (![' ', 'ArrowUp', 'w', 'W', 'Enter'].includes(event.key)) return false;
      flap();
      return true;
    };
    g.onPointer = (_point, type) => { if (type === 'down') flap(); return true; };

    g.update = (dt) => {
      g.time += dt;
      g.speed = Math.min(470, 250 + g.score * 0.35 + g.time * 2.4);
      g.gapH = Math.max(166, 238 - g.score * 0.10 - g.time * 0.42);
      g.bird.v = Math.min(980, g.bird.v + 2050 * dt);
      g.bird.y += g.bird.v * dt;
      g.bird.rot = clamp(g.bird.v / 1200, -0.55, 0.85);
      g.invuln = Math.max(0, g.invuln - dt);
      g.crashing = Math.max(0, g.crashing - dt);
      g.trail.push({ x: g.bird.x, y: g.bird.y });
      if (g.trail.length > 22) g.trail.shift();

      if (g.bird.y - BIRD_R < 0) { g.bird.y = BIRD_R; g.bird.v = 40; }
      if (g.bird.y + BIRD_R > H - 44) { g.bird.y = H - 44 - BIRD_R; crash(); }

      if (!g.gates.length || g.gates[g.gates.length - 1].x < W - 390) addGate();
      for (const gate of g.gates) {
        gate.x -= g.speed * dt;
        const inX = g.bird.x + BIRD_R > gate.x && g.bird.x - BIRD_R < gate.x + GATE_W;
        const edge = BIRD_R * 0.82;
        if (inX && (g.bird.y - edge < gate.y - gate.gap / 2 || g.bird.y + edge > gate.y + gate.gap / 2)) {
          crash();
          break;
        }
        if (!gate.passed && gate.x + GATE_W < g.bird.x - BIRD_R) {
          gate.passed = true;
          const perfect = Math.abs(g.bird.y - gate.y) < 28;
          g.combo = Math.min(9, g.combo + 1);
          g.bestCombo = Math.max(g.bestCombo, g.combo);
          const points = (perfect ? 22 : 12) * g.combo;
          g.score += points;
          floatText(g.floats, g.bird.x + 26, gate.y, (perfect ? 'LOCKED +' : '+') + points,
            perfect ? C.warn : C.accent, perfect ? 24 : 20);
          spawnParticles(g.parts, gate.x + GATE_W, g.bird.y, perfect ? 18 : 10, {
            color: perfect ? C.warn : C.accent, min: 40, max: 190, life: 0.5, gravity: 80, size: 2.4,
          });
          Sound.lock();
        }
      }
      g.gates = g.gates.filter((gate) => gate.x > -GATE_W - 40);
      g.parts = stepParticles(g.parts, dt);
      g.floats = stepFloats(g.floats, dt);
      g.shake = Math.max(0, g.shake - dt * 34);
      g.flash = Math.max(0, g.flash - dt * 1.8);
    };

    function drawBackground() {
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, '#060913');
      grad.addColorStop(0.48, '#08101f');
      grad.addColorStop(1, '#04060c');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
      const aurora = ctx.createRadialGradient(W * 0.7, H * 0.2, 30, W * 0.7, H * 0.2, H);
      aurora.addColorStop(0, 'rgba(122,162,255,0.16)');
      aurora.addColorStop(0.5, 'rgba(197,140,255,0.05)');
      aurora.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = aurora;
      ctx.fillRect(0, 0, W, H);
      starfield(ctx, g.time * 20);
      // spectrum bands drifting behind the play field
      for (let i = 0; i < 10; i += 1) {
        const bw = 46;
        const x = ((i * 173 - g.time * (12 + i * 2)) % (W + 200)) - 100;
        const hue = (i * 29 + g.time * 8) % 360;
        ctx.fillStyle = 'hsla(' + hue + ', 60%, 55%, 0.035)';
        ctx.fillRect(x, 0, bw, H);
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.045)';
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 64) {
        ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke();
      }
      for (let y = 0; y < H; y += 64) {
        ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke();
      }
      // noise floor
      ctx.strokeStyle = 'rgba(242,180,85,0.30)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x <= W; x += 8) {
        const y = H - 44 + Math.sin(x / 46 + g.time * 4) * 3 + Math.sin(x / 13 + g.time * 9) * 1.2;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    g.draw = () => {
      drawBackground();
      ctx.save();
      // gates
      for (const gate of g.gates) {
        const topH = gate.y - gate.gap / 2;
        const botY = gate.y + gate.gap / 2;
        const hue = 176 + gate.hue * 52;
        const post = ctx.createLinearGradient(gate.x, 0, gate.x + GATE_W, 0);
        post.addColorStop(0, 'hsla(' + hue + ', 80%, 55%, 0.20)');
        post.addColorStop(0.5, 'hsla(' + hue + ', 88%, 62%, 0.55)');
        post.addColorStop(1, 'hsla(' + hue + ', 80%, 55%, 0.20)');
        ctx.fillStyle = post;
        roundRect(ctx, gate.x, 0, GATE_W, Math.max(0, topH), 10); ctx.fill();
        roundRect(ctx, gate.x, botY, GATE_W, Math.max(0, H - 44 - botY), 10); ctx.fill();
        ctx.strokeStyle = 'hsla(' + hue + ', 90%, 68%, 0.9)';
        ctx.lineWidth = 2;
        ctx.strokeRect(gate.x + 1, Math.max(0, topH) - 2, GATE_W - 2, 3);
        ctx.strokeRect(gate.x + 1, botY - 1, GATE_W - 2, 3);
        // frequency ticks inside the posts
        ctx.strokeStyle = 'rgba(255,255,255,0.12)';
        ctx.lineWidth = 1;
        for (let y = 16; y < topH - 10; y += 26) {
          ctx.beginPath(); ctx.moveTo(gate.x + 10, y); ctx.lineTo(gate.x + GATE_W - 10, y); ctx.stroke();
        }
        for (let y = botY + 20; y < H - 60; y += 26) {
          ctx.beginPath(); ctx.moveTo(gate.x + 10, y); ctx.lineTo(gate.x + GATE_W - 10, y); ctx.stroke();
        }
        // lock band glow
        const band = ctx.createLinearGradient(gate.x, 0, gate.x + GATE_W, 0);
        band.addColorStop(0, 'rgba(79,214,192,0)');
        band.addColorStop(0.5, 'rgba(79,214,192,0.10)');
        band.addColorStop(1, 'rgba(79,214,192,0)');
        ctx.fillStyle = band;
        ctx.fillRect(gate.x, topH, GATE_W, gate.gap);
      }

      // trail / carrier waveform
      if (g.trail.length > 2) {
        ctx.strokeStyle = 'rgba(122,162,255,0.55)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        for (let i = 0; i < g.trail.length; i += 1) {
          const p = g.trail[i];
          const y = p.y + Math.sin(g.time * 18 + i * 0.8) * 4;
          if (i === 0) ctx.moveTo(p.x, y); else ctx.lineTo(p.x, y);
        }
        ctx.stroke();
        ctx.strokeStyle = 'rgba(79,214,192,0.20)';
        ctx.lineWidth = 8;
        ctx.stroke();
      }

      // packet
      const b = g.bird;
      const blinking = g.invuln > 0 && Math.floor(g.invuln * 12) % 2 === 0;
      if (!blinking) {
        ctx.save();
        ctx.translate(b.x, b.y);
        ctx.rotate(b.rot * 0.5);
        glow(ctx, C.accent, 24);
        const body = ctx.createRadialGradient(-5, -6, 2, 0, 0, BIRD_R + 6);
        body.addColorStop(0, '#eafffb');
        body.addColorStop(0.45, C.accent);
        body.addColorStop(1, '#0d5d54');
        ctx.fillStyle = body;
        ctx.beginPath();
        ctx.ellipse(0, 0, BIRD_R + 6, BIRD_R, 0, 0, Math.PI * 2);
        ctx.fill();
        noGlow(ctx);
        ctx.strokeStyle = 'rgba(255,255,255,0.85)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(-9, -3); ctx.lineTo(0, -3);
        ctx.moveTo(-9, 4); ctx.lineTo(6, 4);
        ctx.stroke();
        // antenna
        ctx.strokeStyle = 'rgba(255,255,255,0.7)';
        ctx.beginPath(); ctx.moveTo(2, -BIRD_R + 2); ctx.lineTo(8, -BIRD_R - 8); ctx.stroke();
        ctx.fillStyle = C.warn;
        ctx.beginPath(); ctx.arc(8, -BIRD_R - 9, 2.6, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }

      drawParticles(ctx, g.parts);
      drawFloats(ctx, g.floats);

      hudText(ctx, 'SCORE ' + fmt(g.score), 28, 40, { color: C.text, size: 22, weight: 800 });
      hudText(ctx, 'PACKETS', W - 230, 40, { align: 'right', size: 12 });
      for (let i = 0; i < 3; i += 1) {
        const on = i < g.lives;
        ctx.fillStyle = on ? C.green : 'rgba(255,255,255,0.12)';
        glow(ctx, on ? C.green : 'transparent', on ? 14 : 0);
        roundRect(ctx, W - 214 + i * 30, 48, 22, 8, 4); ctx.fill();
        noGlow(ctx);
      }
      hudText(ctx, 'BAND ' + Math.round(g.gapH) + 'px', W - 28, 40, { align: 'right', size: 15, color: C.dim });
      hudText(ctx, 'COMBO x' + Math.max(1, g.combo), W - 28, 64, { align: 'right', size: 13, color: g.combo > 1 ? C.accent : C.dim });
      ctx.restore();

      if (g.flash > 0) {
        ctx.fillStyle = 'rgba(255,80,80,' + (g.flash * 0.4) + ')';
        ctx.fillRect(0, 0, W, H);
      }
    };
    return g;
  }

  // ========================================================== Rain Fade Defender
  function createFade() {
    const groundY = H - 96;
    const g = {
      id: 'fade', unit: 'kills', score: 0, time: 0, over: false, wave: 1,
      sites: [0.24, 0.5, 0.76].map((f) => ({ kind: 'site', x: W * f, alive: true, hit: 0 })),
      batteries: [0.12, 0.5, 0.88].map((f, i) => ({ kind: 'battery', x: W * f, ammo: 10, alive: true, selected: i === 1 })),
      incoming: [], rockets: [], booms: [], parts: [], floats: [], rain: [],
      crosshair: { x: W / 2, y: H * 0.42 }, waveCells: 8, spawned: 0, spawnIn: 1.2,
      waveGap: 0, kills: 0, selected: 1, shake: 0, flash: 0,       alarm: 0,
    };
    g.startWave = startWave;
    for (let i = 0; i < 90; i += 1) g.rain.push({ x: rand(0, W), y: rand(0, H), v: rand(420, 900), a: rand(0.04, 0.14) });

    function aliveBatteries() { return g.batteries.filter((b) => b.alive && b.ammo > 0); }
    function aliveSites() { return g.sites.filter((s) => s.alive); }

    function fire(x, y, batteryIndex) {
      const list = aliveBatteries();
      if (!list.length) { floatText(g.floats, W / 2, groundY - 40, 'NO INTERCEPTORS', C.bad, 18); return false; }
      let battery = null;
      if (batteryIndex !== undefined) battery = g.batteries[batteryIndex];
      if (!battery || !battery.alive || battery.ammo <= 0) {
        battery = list.reduce((best, b) => (Math.abs(b.x - x) < Math.abs(best.x - x) ? b : best), list[0]);
      }
      battery.ammo -= 1;
      g.rockets.push({ x0: battery.x, y0: groundY - 26, x1: clamp(x, 30, W - 30), y1: clamp(y, 40, groundY - 12), t: 0, dur: 0.62, trail: [] });
      Sound.launch();
      return true;
    }

    function boom(x, y) {
      g.booms.push({ x, y, age: 0, dur: 1.05, maxR: 118, killed: new Set() });
      g.shake = Math.max(g.shake, 5);
      spawnParticles(g.parts, x, y, 26, {
        color: C.warn, min: 40, max: 330, life: 0.65, gravity: 120, size: 3.2,
      });
      Sound.boom();
    }

    function hitSite(site) {
      if (!site.alive) return;
      site.alive = false;
      site.hit = 1;
      g.shake = 16;
      g.flash = 0.3;
      spawnParticles(g.parts, site.x, groundY - 20, 40, {
        color: C.bad, min: 70, max: 420, life: 0.9, gravity: 520, size: 4,
      });
      floatText(g.floats, site.x, groundY - 70, 'SITE LOST', C.bad, 24);
      Sound.crash();
      if (!aliveSites().length) end('All sites lost');
    }

    function hitBattery(battery) {
      if (!battery.alive) return;
      battery.alive = false;
      battery.ammo = 0;
      g.shake = 12;
      spawnParticles(g.parts, battery.x, groundY - 10, 26, {
        color: C.bad, min: 60, max: 320, life: 0.8, gravity: 480, size: 3.4,
      });
      floatText(g.floats, battery.x, groundY - 56, 'LAUNCHER DOWN', C.bad, 18);
      Sound.miss();
    }

    function startWave() {
      g.waveCells = 7 + g.wave * 2;
      g.spawned = 0;
      g.spawnIn = 1.0;
      g.alarm = 1.2;
      for (const battery of g.batteries) if (battery.alive) battery.ammo = 10;
      for (const site of g.sites) site.hit = Math.max(0, site.hit - 0.4);
      floatText(g.floats, W / 2, H * 0.3, 'WAVE ' + g.wave, C.warn, 34);
      Sound.alarm();
    }

    g.onKey = (event) => {
      if (event.key === '1' || event.key === '2' || event.key === '3') {
        const idx = Number(event.key) - 1;
        g.batteries.forEach((b, i) => { b.selected = i === idx; });
        g.selected = idx;
        return true;
      }
      if (event.key === ' ') { fire(g.crosshair.x, g.crosshair.y, g.selected); return true; }
      if (event.key === 'ArrowLeft' || event.key === 'a' || event.key === 'A') { g.crosshair.x = clamp(g.crosshair.x - 42, 20, W - 20); return true; }
      if (event.key === 'ArrowRight' || event.key === 'd' || event.key === 'D') { g.crosshair.x = clamp(g.crosshair.x + 42, 20, W - 20); return true; }
      if (event.key === 'ArrowUp' || event.key === 'w' || event.key === 'W') { g.crosshair.y = clamp(g.crosshair.y - 42, 30, groundY - 20); return true; }
      if (event.key === 'ArrowDown' || event.key === 's' || event.key === 'S') { g.crosshair.y = clamp(g.crosshair.y + 42, 30, groundY - 20); return true; }
      return false;
    };
    g.onMove = (point) => { g.crosshair.x = point.x; g.crosshair.y = point.y; };
    g.onPointer = (point, type) => {
      g.crosshair.x = point.x;
      g.crosshair.y = point.y;
      if (type === 'down') fire(point.x, point.y);
      return true;
    };

    g.update = (dt) => {
      g.time += dt;
      for (const drop of g.rain) {
        drop.y += drop.v * dt;
        drop.x -= 110 * dt;
        if (drop.y > H) { drop.y = -20; drop.x = rand(0, W + 200); }
        if (drop.x < -20) drop.x = W + 10;
      }
      g.alarm = Math.max(0, g.alarm - dt);
      g.shake = Math.max(0, g.shake - dt * 30);
      g.flash = Math.max(0, g.flash - dt * 1.6);

      if (g.waveGap > 0) {
        g.waveGap -= dt;
        if (g.waveGap <= 0) startWave();
      } else {
        g.spawnIn -= dt;
        if (g.spawned < g.waveCells && g.spawnIn <= 0) {
          const targets = [...g.sites.filter((s) => s.alive), ...g.batteries.filter((b) => b.alive)];
          if (targets.length) {
            const target = targets[Math.floor(rand(0, targets.length))];
            const sx = rand(60, W - 60);
            const speed = 70 + g.wave * 7 + rand(-8, 12);
            g.incoming.push({ x: sx, y: -30, tx: target.x, ty: groundY - 14, t: 0, dur: dist(sx, -30, target.x, groundY - 14) / speed, kind: target.kind, target });
          }
          g.spawned += 1;
          g.spawnIn = Math.max(0.22, 0.72 - g.wave * 0.03);
        }
        if (g.spawned >= g.waveCells && !g.incoming.length) {
          const bonus = aliveSites().length * 75;
          g.score += bonus;
          if (bonus) floatText(g.floats, W / 2, H * 0.36, 'WAVE CLEAR +' + bonus, C.accent, 26);
          g.wave += 1;
          g.waveGap = 2.2;
          Sound.wave();
        }
      }

      for (const m of g.incoming) {
        m.t += dt;
        if (m.startX === undefined) { m.startX = m.x; m.startY = m.y; m.trail = []; }
        const k = clamp(m.t / m.dur, 0, 1);
        m.x = m.startX + (m.tx - m.startX) * k;
        m.y = m.startY + (m.ty - m.startY) * k;
        m.trail.push({ x: m.x, y: m.y });
        if (m.trail.length > 18) m.trail.shift();
        if (k >= 1) {
          m.dead = true;
          if (m.target && m.target.alive) {
            if (m.kind === 'battery') hitBattery(m.target);
            else hitSite(m.target);
          } else {
            boom(m.tx, m.ty);
            g.flash = Math.max(g.flash, 0.12);
          }
        }
      }
      g.incoming = g.incoming.filter((m) => !m.dead);

      for (const r of g.rockets) {
        r.t += dt;
        r.trail.push({ x: r.x0 + (r.x1 - r.x0) * clamp(r.t / r.dur, 0, 1), y: r.y0 + (r.y1 - r.y0) * clamp(r.t / r.dur, 0, 1) });
        if (r.trail.length > 16) r.trail.shift();
        if (r.t >= r.dur) { r.dead = true; boom(r.x1, r.y1); }
      }
      g.rockets = g.rockets.filter((r) => !r.dead);

      for (const b of g.booms) {
        b.age += dt;
        const k = clamp(b.age / b.dur, 0, 1);
        b.r = b.maxR * Math.sin(Math.PI * k);
        for (const m of g.incoming) {
          if (m.dead || b.killed.has(m)) continue;
          if (dist(m.x, m.y, b.x, b.y) <= b.r + 14) {
            b.killed.add(m);
            m.dead = true;
            g.score += 25;
            g.kills += 1;
            spawnParticles(g.parts, m.x, m.y, 10, {
              color: C.accent, min: 30, max: 160, life: 0.4, gravity: 60, size: 2.2,
            });
          }
        }
        if (k >= 1) b.dead = true;
      }
      g.incoming = g.incoming.filter((m) => !m.dead);
      g.booms = g.booms.filter((b) => !b.dead);
      g.parts = stepParticles(g.parts, dt);
      g.floats = stepFloats(g.floats, dt);
      for (const site of g.sites) site.hit = Math.max(0, site.hit - dt * 0.8);
    };

    function drawSky() {
      const grad = ctx.createLinearGradient(0, 0, 0, H);
      grad.addColorStop(0, '#05070d');
      grad.addColorStop(0.55, '#0a1424');
      grad.addColorStop(1, '#03060a');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, H);
      // storm clouds
      for (let i = 0; i < 5; i += 1) {
        const cx = ((i * 311 + g.time * (6 + i * 3)) % (W + 400)) - 200;
        const cy = 60 + i * 34 + Math.sin(g.time * 0.6 + i) * 10;
        const rg = ctx.createRadialGradient(cx, cy, 10, cx, cy, 220);
        rg.addColorStop(0, 'rgba(122,162,255,0.10)');
        rg.addColorStop(1, 'rgba(122,162,255,0)');
        ctx.fillStyle = rg;
        ctx.fillRect(cx - 220, cy - 120, 440, 260);
      }
      // rain
      ctx.strokeStyle = 'rgba(160,200,255,0.16)';
      ctx.lineWidth = 1.2;
      for (const drop of g.rain) {
        ctx.globalAlpha = drop.a;
        ctx.beginPath(); ctx.moveTo(drop.x, drop.y); ctx.lineTo(drop.x - 2, drop.y + 12); ctx.stroke();
      }
      ctx.globalAlpha = 1;
      starfield(ctx, g.time * 6);
    }

    function drawGround() {
      const ground = ctx.createLinearGradient(0, groundY, 0, H);
      ground.addColorStop(0, '#0a1118');
      ground.addColorStop(1, '#04070b');
      ctx.fillStyle = ground;
      ctx.fillRect(0, groundY, W, H - groundY);
      ctx.strokeStyle = 'rgba(79,214,192,0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, groundY + 0.5); ctx.lineTo(W, groundY + 0.5); ctx.stroke();
      // towers (cities)
      for (const site of g.sites) {
        const x = site.x;
        const color = site.alive ? C.accent : C.bad;
        ctx.globalAlpha = site.alive ? 1 : 0.45;
        ctx.strokeStyle = color;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(x, groundY);
        ctx.lineTo(x, groundY - 72);
        ctx.moveTo(x - 22, groundY - 52);
        ctx.lineTo(x + 22, groundY - 52);
        ctx.stroke();
        // dish
        ctx.beginPath();
        ctx.arc(x, groundY - 66, 19, Math.PI * 1.05, Math.PI * 1.95);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath(); ctx.arc(x, groundY - 78, 3.5, 0, Math.PI * 2); ctx.fill();
        if (site.alive) {
          glow(ctx, C.accent, 18);
          ctx.globalAlpha = 0.7 + Math.sin(g.time * 3 + x) * 0.2;
          ctx.fillStyle = C.green;
          ctx.beginPath(); ctx.arc(x, groundY - 96, 2.5, 0, Math.PI * 2); ctx.fill();
          noGlow(ctx);
        } else {
          ctx.strokeStyle = C.bad;
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.moveTo(x - 16, groundY - 66); ctx.lineTo(x + 16, groundY - 34);
          ctx.moveTo(x + 16, groundY - 66); ctx.lineTo(x - 16, groundY - 34);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
      // batteries
      for (const battery of g.batteries) {
        const x = battery.x;
        const selected = battery.selected;
        ctx.strokeStyle = battery.alive ? (selected ? C.warn : 'rgba(242,180,85,0.55)') : 'rgba(255,111,111,0.4)';
        ctx.lineWidth = 2;
        roundRect(ctx, x - 26, groundY + 8, 52, 24, 6); ctx.stroke();
        ctx.fillStyle = battery.alive ? (selected ? C.warn : 'rgba(242,180,85,0.35)') : 'rgba(255,111,111,0.25)';
        for (let i = 0; i < 10; i += 1) {
          if (i < battery.ammo) ctx.fillRect(x - 22 + i * 4.4, groundY + 14, 3, 12);
        }
        if (selected && battery.alive) {
          glow(ctx, C.warn, 20);
          ctx.beginPath(); ctx.moveTo(x, groundY + 8); ctx.lineTo(x - 7, groundY - 2); ctx.lineTo(x + 7, groundY - 2); ctx.closePath(); ctx.fill();
          noGlow(ctx);
        }
      }
    }

    g.draw = () => {
      drawSky();
      drawGround();
      ctx.save();

      // targets / incoming
      for (const m of g.incoming) {
        if (m.startX === undefined) continue;
        // A short meteor tail, not a line to the target: the incoming cell has to be read in flight.
        for (let i = 0; i < (m.trail || []).length; i += 1) {
          const p = m.trail[i];
          const a = (i + 1) / m.trail.length;
          ctx.globalAlpha = a * 0.45;
          ctx.fillStyle = C.bad;
          ctx.beginPath(); ctx.arc(p.x, p.y, 2 + a * 3.4, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = 1;
        glow(ctx, C.bad, 20);
        ctx.fillStyle = C.bad;
        ctx.beginPath(); ctx.arc(m.x, m.y, 6, 0, Math.PI * 2); ctx.fill();
        noGlow(ctx);
        // target warning ring
        const warn = 8 + Math.sin(g.time * 10 + m.x) * 3;
        ctx.strokeStyle = 'rgba(255,111,111,0.55)';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(m.tx, m.ty - 12, warn, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = 'rgba(255,180,180,0.7)';
        ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(m.x - 3, m.y - 22); ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,0.75)';
        ctx.beginPath(); ctx.arc(m.x - 3, m.y - 22, 2, 0, Math.PI * 2); ctx.fill();
      }

      // interceptors
      for (const r of g.rockets) {
        for (let i = 0; i < r.trail.length; i += 1) {
          const p = r.trail[i];
          ctx.globalAlpha = (i + 1) / r.trail.length * 0.5;
          ctx.fillStyle = C.accent;
          ctx.beginPath(); ctx.arc(p.x, p.y, 2.6, 0, Math.PI * 2); ctx.fill();
        }
        ctx.globalAlpha = 1;
        glow(ctx, C.accent, 22);
        ctx.fillStyle = C.white;
        ctx.beginPath(); ctx.arc(r.trail.length ? r.trail[r.trail.length - 1].x : r.x0,
          r.trail.length ? r.trail[r.trail.length - 1].y : r.y0, 4.5, 0, Math.PI * 2); ctx.fill();
        noGlow(ctx);
      }

      // explosions
      for (const b of g.booms) {
        const a = 1 - clamp(b.age / b.dur, 0, 1);
        glow(ctx, C.warn, 30);
        const rg = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, Math.max(1, b.r));
        rg.addColorStop(0, 'rgba(255,255,255,' + (0.55 * a) + ')');
        rg.addColorStop(0.35, 'rgba(242,180,85,' + (0.35 * a) + ')');
        rg.addColorStop(1, 'rgba(255,111,111,0)');
        ctx.fillStyle = rg;
        ctx.beginPath(); ctx.arc(b.x, b.y, Math.max(1, b.r), 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,' + (0.55 * a) + ')';
        ctx.lineWidth = 2.4;
        ctx.beginPath(); ctx.arc(b.x, b.y, Math.max(1, b.r), 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = 'rgba(242,180,85,' + (0.35 * a) + ')';
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(b.x, b.y, Math.max(1, b.r * 0.62), 0, Math.PI * 2); ctx.stroke();
        noGlow(ctx);
      }

      drawParticles(ctx, g.parts);
      drawFloats(ctx, g.floats);

      // crosshair
      const ch = g.crosshair;
      ctx.strokeStyle = 'rgba(79,214,192,0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(ch.x, ch.y, 16, 0, Math.PI * 2);
      ctx.moveTo(ch.x - 26, ch.y); ctx.lineTo(ch.x - 9, ch.y);
      ctx.moveTo(ch.x + 9, ch.y); ctx.lineTo(ch.x + 26, ch.y);
      ctx.moveTo(ch.x, ch.y - 26); ctx.lineTo(ch.x, ch.y - 9);
      ctx.moveTo(ch.x, ch.y + 9); ctx.lineTo(ch.x, ch.y + 26);
      ctx.stroke();

      hudText(ctx, 'SCORE ' + fmt(g.score), 28, 40, { color: C.text, size: 22, weight: 800 });
      hudText(ctx, 'WAVE ' + g.wave, 28, 66, { color: C.warn, size: 15 });
      hudText(ctx, 'SITES', W - 230, 40, { align: 'right', size: 12 });
      for (let i = 0; i < g.sites.length; i += 1) {
        ctx.fillStyle = g.sites[i].alive ? C.green : 'rgba(255,255,255,0.12)';
        glow(ctx, g.sites[i].alive ? C.green : 'transparent', g.sites[i].alive ? 12 : 0);
        roundRect(ctx, W - 214 + i * 34, 48, 24, 8, 4); ctx.fill();
        noGlow(ctx);
      }
      const ammo = g.batteries.reduce((sum, b) => sum + (b.alive ? b.ammo : 0), 0);
      hudText(ctx, 'INTERCEPTORS ' + ammo, W - 28, 40, { align: 'right', size: 13, color: ammo ? C.dim : C.bad });
      if (g.waveGap > 0) {
        ctx.fillStyle = 'rgba(6,9,15,0.55)';
        ctx.fillRect(0, 0, W, H);
        ctx.textAlign = 'center';
        ctx.fillStyle = C.accent;
        ctx.font = '800 40px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText('WAVE ' + (g.wave - 1) + ' CLEAR', W / 2, H / 2 - 10);
        ctx.fillStyle = C.text;
        ctx.font = '700 20px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText('next wave in ' + Math.ceil(g.waveGap) + '…', W / 2, H / 2 + 28);
        ctx.textAlign = 'left';
      }
      ctx.restore();
      if (g.flash > 0) {
        ctx.fillStyle = 'rgba(255,100,100,' + (g.flash * 0.35) + ')';
        ctx.fillRect(0, 0, W, H);
      }
      if (g.alarm > 0 && Math.floor(g.alarm * 6) % 2 === 0) {
        ctx.fillStyle = 'rgba(255,80,80,0.06)';
        ctx.fillRect(0, 0, W, H);
      }
    };
    return g;
  }

  // ---------------------------------------------------------------- idle art
  function drawIdle(id) {
    if (!ctx) return;
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, '#05070c');
    grad.addColorStop(0.6, '#08111d');
    grad.addColorStop(1, '#04070b');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    for (let x = 0; x < W; x += 64) { ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, H); ctx.stroke(); }
    for (let y = 0; y < H; y += 64) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(W, y + 0.5); ctx.stroke(); }
    if (id === 'splicer') {
      for (let i = 0; i < 3; i += 1) {
        const x = W * (0.2 + i * 0.3);
        ctx.strokeStyle = LANES[i].color;
        ctx.globalAlpha = 0.28;
        ctx.lineWidth = 6;
        ctx.beginPath(); ctx.moveTo(x, 80); ctx.lineTo(x, H - 158); ctx.stroke();
        ctx.globalAlpha = 1;
      }
    } else if (id === 'tuner') {
      ctx.strokeStyle = 'rgba(79,214,192,0.16)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let x = 0; x <= W; x += 6) {
        const y = H / 2 + Math.sin(x / 46) * 90 * Math.sin(x / 380);
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(122,162,255,0.14)';
      ctx.lineWidth = 1.4;
      for (let i = 0; i < 26; i += 1) {
        const x = (i * 131) % W;
        ctx.beginPath(); ctx.moveTo(x, (i * 47) % H); ctx.lineTo(x - 5, ((i * 47) % H) + 26); ctx.stroke();
      }
    }
  }

  // ---------------------------------------------------------------- lifecycle
  function end(reason) {
    if (!game || game.over) return;
    game.over = true;
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    renderFrame();
    const score = Math.max(0, Math.round(game.score));
    Sound.over();
    if (typeof submitScore === 'function') submitScore(game.id, score);
    const entry = boardEntry(game.id);
    const best = entry && entry.my_best !== null && entry.my_best !== undefined ? entry.my_best : null;
    const extra = game.id === 'splicer'
      ? 'best combo x' + Math.max(1, game.bestCombo)
      : game.id === 'tuner'
        ? 'best streak x' + Math.max(1, game.bestCombo) + ' · ' + Math.round(game.time) + 's'
        : Math.max(0, game.wave - 1) + ' waves · ' + game.kills + ' intercepts';
    const eyebrow = game.id === 'splicer' ? 'SHIFT OVER' : game.id === 'tuner' ? 'SIGNAL LOST' : 'SITES LOST';
    const newBest = best === null ? score > 0 : score > best;
    showOverlay(eyebrow, reason || 'Round over',
      score + ' ' + (game.unit || 'points') + ' · ' + extra + (newBest ? ' · NEW BEST' : ''),
      'Play again');
    $('arcade-status').textContent = 'Last run: ' + score + ' ' + (game.unit || 'points');
  }

  function renderFrame() {
    if (!game || !ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    if (game.shake > 0) ctx.translate(rand(-game.shake, game.shake), rand(-game.shake, game.shake));
    game.draw();
    ctx.restore();
  }

  function frame(ts) {
    if (!game || game.over) return;
    if (!lastTs) lastTs = ts;
    const dt = Math.min(0.05, Math.max(0, (ts - lastTs) / 1000));
    lastTs = ts;
    if (!viewVisible()) { raf = null; return; }
    game.update(dt);
    if (game.over) return;
    renderFrame();
    raf = requestAnimationFrame(frame);
  }

  function stopLoop() {
    if (raf) cancelAnimationFrame(raf);
    raf = null;
    if (game) {
      if (typeof game.cleanup === 'function') game.cleanup();
      game = null;
    }
    lastTs = 0;
  }

  function startGame() {
    if (active === 'duel') return;
    Sound.setMood(active);
    Sound.unlock();
    stopLoop();
    hideOverlay();
    const maker = { splicer: createSplicer, tuner: createTuner, fade: createFade }[active];
    if (!maker) return;
    game = maker();
    if (typeof game.startWave === 'function') game.startWave();
    $('arcade-play').textContent = 'Play again';
    $('arcade-status').textContent = GAME_INFO[active].duration;
    lastTs = 0;
    raf = requestAnimationFrame(frame);
  }


  function stopGame() {
    stopLoop();
    showOverlay('NOC ARCADE', GAME_INFO[active].name, GAME_INFO[active].blurb, 'Play');
    $('arcade-play').textContent = 'Play';
    $('arcade-status').textContent = '';
    drawIdle(active);
  }

  function showOverlay(eyebrow, title, text, button) {
    $('arcade-over-eyebrow').textContent = eyebrow;
    $('arcade-over-title').textContent = title;
    $('arcade-over-text').textContent = text;
    $('arcade-over-button').textContent = button;
    showOverlayNode(true);
  }
  function hideOverlay() { showOverlayNode(false); }
  function showOverlayNode(visible) { if (overlay) overlay.hidden = !visible; }

  function selectGame(id) {
    if (!GAME_INFO[id]) return;
    stopLoop();
    active = id;
    try { localStorage.setItem('noc.arcade.game', id); } catch (_) { /* private mode */ }
    for (const tab of document.querySelectorAll('[data-arcade-game]')) {
      tab.setAttribute('aria-selected', tab.dataset.arcadeGame === id ? 'true' : 'false');
    }
    const info = GAME_INFO[id];
    const duel = id === 'duel';
    $('arcade-title').textContent = info.name;
    $('arcade-blurb').textContent = info.blurb;
    $('arcade-keys').textContent = info.keys;
    if ($('arcade-over-keys')) $('arcade-over-keys').textContent = info.keys;
    $('arcade-duration').textContent = info.duration;
    $('arcade-input').textContent = info.brief.input;
    $('arcade-play').hidden = duel;
    $('arcade-screen').hidden = duel;
    if (window.Duel) {
      if (duel) Duel.show();
      else Duel.hide();
    }
    paintBrief(id);
    updateHeaderBest();
    Sound.setMood(id);
    if (root && !root.hidden && !document.hidden) Sound.unlock();
    syncFullscreen();
    if (duel) {
      $('arcade-status').textContent = 'Rooms are made on the spot; nothing is stored but the score.';
      return;
    }
    drawIdle(id);
    showOverlay('NOC ARCADE', info.name, info.blurb, 'Play');
    $('arcade-play').textContent = 'Play';
    $('arcade-status').textContent = info.duration;
  }

  // ---------------------------------------------------------------- briefing
  // The how-to sits beside the playfield rather than under it: the same pane the game runs in, with the
  // goal, the keys and the scoring in one glance. Packet Duel's card glossary comes from the hub.
  function briefSection(title, lines, kind) {
    const wrap = document.createElement('section');
    wrap.className = 'brief-section';
    const head = document.createElement('h4');
    head.textContent = title;
    wrap.appendChild(head);
    const list = document.createElement(kind === 'keys' ? 'div' : 'ul');
    list.className = kind === 'keys' ? 'brief-keys' : 'brief-list';
    for (const line of lines) {
      if (kind === 'keys') {
        const item = document.createElement('span');
        item.className = 'brief-key';
        item.textContent = line;
        list.appendChild(item);
      } else {
        const item = document.createElement('li');
        item.textContent = line;
        list.appendChild(item);
      }
    }
    wrap.appendChild(list);
    return wrap;
  }

  function paintBrief(id) {
    const box = $('arcade-how');
    if (!box) return;
    const info = GAME_INFO[id];
    box.replaceChildren();
    const goal = document.createElement('p');
    goal.className = 'brief-goal';
    goal.textContent = info.brief.goal;
    box.appendChild(goal);
    box.appendChild(briefSection('Controls', info.brief.controls, 'keys'));
    box.appendChild(briefSection('Points', info.brief.score, 'list'));
    const tip = document.createElement('p');
    tip.className = 'brief-tip';
    tip.textContent = info.brief.tip;
    box.appendChild(tip);
    const tag = $('arcade-brief-tag');
    if (tag) tag.textContent = id === 'duel' ? '1 or 2 players' : 'solo';
    if (id === 'duel') box.appendChild(duelGlossary());
  }

  function duelGlossary() {
    const wrap = document.createElement('section');
    wrap.className = 'brief-section';
    const head = document.createElement('h4');
    head.textContent = 'Cards';
    wrap.appendChild(head);
    const list = document.createElement('div');
    list.className = 'brief-cards';
    const known = window.Duel && typeof Duel.glossary === 'function' ? Duel.glossary() : [];
    if (!known.length) {
      const waiting = document.createElement('p');
      waiting.className = 'muted small';
      waiting.textContent = 'The card list loads with the table.';
      list.appendChild(waiting);
      wrap.dataset.empty = '1';
    } else {
      for (const card of known) {
        const row = document.createElement('div');
        row.className = 'brief-card';
        const name = document.createElement('span');
        name.className = 'brief-card-name';
        name.textContent = card.name;
        const cost = document.createElement('span');
        cost.className = 'brief-card-cost';
        cost.textContent = card.cost + '⚡';
        const text = document.createElement('span');
        text.className = 'brief-card-text';
        text.textContent = card.text;
        row.append(name, cost, text);
        list.appendChild(row);
      }
    }
    wrap.appendChild(list);
    return wrap;
  }

  // ---------------------------------------------------------------- fullscreen
  // Fullscreen means the game window, not the room around it: the canvas for a solo game, the table
  // for Packet Duel. The briefing, tabs and boards stay on the page they belong to.
  function gameSurface() {
    return active === 'duel' ? $('duel-panel') : $('arcade-screen');
  }

  function isSurfaceFull(surface) {
    return Boolean(surface) && (document.fullscreenElement === surface || surface.classList.contains('arcade-immersive'));
  }

  function syncFullscreen() {
    const button = $('arcade-full');
    const on = isSurfaceFull(gameSurface());
    if (button) {
      button.textContent = on ? 'Exit fullscreen' : 'Fullscreen';
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function toggleFullscreen() {
    const surface = gameSurface();
    if (!surface) return;
    // The fallback (a browser or phone without the API) leaves with the same button and key.
    if (isSurfaceFull(surface)) {
      surface.classList.remove('arcade-immersive');
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
      syncFullscreen();
      return;
    }
    if (document.fullscreenElement) {
      (document.exitFullscreen ? document.exitFullscreen() : Promise.reject(new Error('no fullscreen')))
        .catch(() => {});
      return;
    }
    if (surface.requestFullscreen) {
      surface.requestFullscreen().catch(() => {
        // A browser that refuses the API (or a phone) still gets the whole screen.
        surface.classList.add('arcade-immersive');
        syncFullscreen();
      });
    } else {
      surface.classList.add('arcade-immersive');
      syncFullscreen();
    }
  }

  function boardEntry(id) {
    if (!boardData || !Array.isArray(boardData.games)) return null;
    return boardData.games.find((entry) => entry.id === id) || null;
  }

  function updateHeaderBest() {
    const entry = boardEntry(active);
    $('arcade-best').textContent = entry && entry.my_best !== null && entry.my_best !== undefined
      ? fmt(entry.my_best) : '—';
    $('arcade-plays').textContent = entry && entry.my_plays
      ? entry.my_plays + (entry.my_plays === 1 ? ' run' : ' runs') : '';
  }

  function paintTabBests() {
    for (const span of document.querySelectorAll('[data-best]')) {
      const entry = boardEntry(span.dataset.best);
      span.textContent = entry && entry.my_best !== null && entry.my_best !== undefined
        ? 'best ' + fmt(entry.my_best) : 'no best';
    }
    updateHeaderBest();
  }

  function updateAudioButtons() {
    const music = $('arcade-music');
    if (music) {
      music.textContent = Sound.musicOn ? 'Music on' : 'Music off';
      music.setAttribute('aria-pressed', Sound.musicOn ? 'true' : 'false');
    }
    const sfx = $('arcade-sound');
    if (sfx) {
      sfx.textContent = Sound.sfxOn ? 'Effects on' : 'Effects off';
      sfx.setAttribute('aria-pressed', Sound.sfxOn ? 'true' : 'false');
    }
  }

  function toggleMusic() {
    Sound.musicOn = !Sound.musicOn;
    try { localStorage.setItem(MUSIC_KEY, Sound.musicOn ? '1' : '0'); } catch (_) { /* private mode */ }
    if (Sound.musicOn) Sound.unlock();
    else Sound.stopMusic();
    updateAudioButtons();
  }

  function toggleSfx() {
    Sound.sfxOn = !Sound.sfxOn;
    try { localStorage.setItem(SFX_KEY, Sound.sfxOn ? '1' : '0'); } catch (_) { /* private mode */ }
    if (Sound.sfxOn) { Sound.init(); Sound.tone(620, 920, 0.1, { type: 'triangle', vol: 0.12 }); }
    updateAudioButtons();
  }

  function pointerPos(event) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: clamp(((event.clientX - rect.left) / Math.max(1, rect.width)) * W, 0, W),
      y: clamp(((event.clientY - rect.top) / Math.max(1, rect.height)) * H, 0, H),
    };
  }

  function bind() {
    if (bound) return;
    bound = true;
    canvas.addEventListener('pointerdown', (event) => {
      canvas.focus();
      if (!game || game.over) return;
      if (typeof game.onPointer === 'function') game.onPointer(pointerPos(event), 'down');
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!game || game.over) return;
      if (typeof game.onMove === 'function') game.onMove(pointerPos(event));
    });
    window.addEventListener('pointerup', () => {
      if (game && typeof game.onPointerUp === 'function') game.onPointerUp();
    });
    window.addEventListener('keydown', (event) => {
      if (!game || game.over) return;
      const tag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (typeof game.onKey === 'function' && game.onKey(event)) event.preventDefault();
    });
    window.addEventListener('keyup', (event) => {
      if (game && typeof game.onKeyUp === 'function' && game.onKeyUp(event)) event.preventDefault();
    });
    for (const tab of document.querySelectorAll('[data-arcade-game]')) {
      tab.addEventListener('click', () => selectGame(tab.dataset.arcadeGame));
    }
    $('arcade-play').addEventListener('click', startGame);
    $('arcade-over-button').addEventListener('click', startGame);
    $('arcade-music').addEventListener('click', toggleMusic);
    $('arcade-sound').addEventListener('click', toggleSfx);
    // Browsers only allow audio after a gesture. The first click or key in the arcade starts the
    // soundtrack; the separate switches decide whether music and effects join it.
    const unlockAudio = () => { if (root && !root.hidden) Sound.unlock(); };
    document.addEventListener('pointerdown', unlockAudio, { passive: true });
    document.addEventListener('keydown', unlockAudio);
    if ($('arcade-full')) $('arcade-full').addEventListener('click', toggleFullscreen);
    if ($('arcade-exit')) $('arcade-exit').addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', syncFullscreen);
    window.addEventListener('keydown', (event) => {
      if (!root || root.hidden) return;
      const tag = event.target && event.target.tagName ? String(event.target.tagName).toUpperCase() : '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (String(event.key || '').toLowerCase() === 'f' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        toggleFullscreen();
      }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (game) stopGame();
        Sound.stopMusic();
      } else if (root && !root.hidden) {
        Sound.unlock();
      }
    });
    // The hub is the source of the card list; repaint the briefing when it arrives.
    window.addEventListener('noc-duel-cards', () => { if (active === 'duel') paintBrief('duel'); });
  }

  window.Arcade = {
    /** Called by app.js when the view opens; `submit` posts a finished score. Bound once per page. */
    start(rootEl, submit, apiCall, notifyFn) {
      root = rootEl;
      canvas = $('arcade-canvas');
      overlay = $('arcade-overlay');
      if (!canvas) return;
      ctx = canvas.getContext('2d');
      if (!ctx) return;
      submitScore = submit || null;
      if (window.Duel && typeof Duel.start === 'function') Duel.start(apiCall, notifyFn);
      syncFullscreen();
      const pref = (key, fallback) => {
        try {
          const value = localStorage.getItem(key);
          return value === null ? fallback : value !== '0';
        } catch (_) { return fallback; }
      };
      const legacyMute = (() => {
        try { return localStorage.getItem(LEGACY_SOUND_KEY) === '0'; } catch (_) { return false; }
      })();
      Sound.sfxOn = pref(SFX_KEY, !legacyMute);
      Sound.musicOn = pref(MUSIC_KEY, !legacyMute);
      Sound.setMood(active);
      Sound.init();
      bind();
      updateAudioButtons();
      let saved = null;
      try { saved = localStorage.getItem('noc.arcade.game'); } catch (_) { saved = null; }
      if (saved && GAME_INFO[saved] && saved !== active) selectGame(saved);
      else selectGame(active);
      paintTabBests();
    },

    /** Leaving the view (or the tab) stops a round without scoring it. */
    stop() {
      if (game) stopGame();
      stopLoop();
      Sound.stopMusic();
      if (window.Duel && typeof Duel.stop === 'function') Duel.stop();
      for (const surface of [$('arcade-screen'), $('duel-panel')]) {
        if (surface) surface.classList.remove('arcade-immersive');
      }
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => {});
      syncFullscreen();
    },

    /** The game's own exit control asks the page to re-read which surface is full. */
    syncFullscreen,

    /** The synthesised sound bank, shared so the duel table is part of the same mute switch. */
    sound: Sound,


    /** app.js hands over the last payload so the pane and tabs can show this person's best. */
    board(payload) {
      boardData = payload || null;
      if (root) paintTabBests();
      return boardData;
    },


    active() { return active; },
  };
}());
