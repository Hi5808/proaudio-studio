'use strict';

class EffectsChain {
  constructor() {
    this.chains = new Map(); // trackId → chain object
    this.selectedTrackId = null;
    this.eqCanvas = null;
    this.eqAnimId = null;

    this.EQ_BANDS = [
      { freq: 60,    type: 'lowshelf',  label: '60Hz',  gain: 0 },
      { freq: 150,   type: 'peaking',   label: '150Hz', gain: 0 },
      { freq: 400,   type: 'peaking',   label: '400Hz', gain: 0 },
      { freq: 1000,  type: 'peaking',   label: '1kHz',  gain: 0 },
      { freq: 2500,  type: 'peaking',   label: '2.5kHz',gain: 0 },
      { freq: 5000,  type: 'peaking',   label: '5kHz',  gain: 0 },
      { freq: 8000,  type: 'peaking',   label: '8kHz',  gain: 0 },
      { freq: 12000, type: 'highshelf', label: '12kHz', gain: 0 },
    ];
  }

  // ── Chain management ──────────────────────────────────────────────────────

  createChain(trackId) {
    if (!audioEngine.ctx) return null;
    const ctx = audioEngine.ctx;

    // EQ filters
    const eqFilters = this.EQ_BANDS.map(band => {
      const f = ctx.createBiquadFilter();
      f.type = band.type;
      f.frequency.value = band.freq;
      f.gain.value = band.gain;
      f.Q.value = (band.type === 'peaking') ? 1.5 : 0.7;
      return f;
    });

    // Reverb (convolver)
    const reverbConv = ctx.createConvolver();
    reverbConv.buffer = this._generateIR(ctx, 2.0, 0.5);
    const reverbGain = ctx.createGain(); reverbGain.gain.value = 0;
    const reverbDry = ctx.createGain();  reverbDry.gain.value = 1;
    const reverbMix = ctx.createGain();  reverbMix.gain.value = 1;

    // Compressor
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.01;
    compressor.release.value = 0.25;
    compressor.knee.value = 6;
    const compBypass = ctx.createGain(); compBypass.gain.value = 1;

    // Delay
    const delayNode = ctx.createDelay(2.0);
    delayNode.delayTime.value = 0.25;
    const delayFeedback = ctx.createGain(); delayFeedback.gain.value = 0.3;
    const delayWet = ctx.createGain();      delayWet.gain.value = 0;
    const delayDry = ctx.createGain();      delayDry.gain.value = 1;
    const delayOut = ctx.createGain();      delayOut.gain.value = 1;

    // Distortion
    const distWaveShaper = ctx.createWaveShaper();
    distWaveShaper.curve = this._makeDistortionCurve(0);
    distWaveShaper.oversample = '4x';
    const distWet = ctx.createGain();  distWet.gain.value = 0;
    const distDry = ctx.createGain();  distDry.gain.value = 1;
    const distOut = ctx.createGain();  distOut.gain.value = 1;

    // Input/Output nodes for this chain
    const input = ctx.createGain();
    const output = ctx.createGain();

    // ── Signal chain wiring ──
    // input → EQ filters in series → compBypass → delay(dry/wet) → distortion(dry/wet) → reverb(dry/wet) → output

    // EQ series chain
    let prev = input;
    for (const f of eqFilters) { prev.connect(f); prev = f; }
    const eqOut = prev; // last eq filter node

    // Compressor path (on by default, but gain pass-through)
    eqOut.connect(compBypass);
    compBypass.connect(compressor);
    const postComp = ctx.createGain(); postComp.gain.value = 1;
    compressor.connect(postComp);

    // Delay (wet/dry parallel)
    postComp.connect(delayDry);
    postComp.connect(delayNode);
    delayNode.connect(delayFeedback);
    delayFeedback.connect(delayNode);
    delayNode.connect(delayWet);
    delayDry.connect(delayOut);
    delayWet.connect(delayOut);

    // Distortion (wet/dry parallel)
    delayOut.connect(distDry);
    delayOut.connect(distWaveShaper);
    distWaveShaper.connect(distWet);
    distDry.connect(distOut);
    distWet.connect(distOut);

    // Reverb (wet/dry parallel)
    distOut.connect(reverbDry);
    distOut.connect(reverbConv);
    reverbConv.connect(reverbGain);
    reverbDry.connect(reverbMix);
    reverbGain.connect(reverbMix);
    reverbMix.connect(output);

    const chain = {
      input, output,
      eqFilters, eqEnabled: false,
      reverbConv, reverbGain, reverbDry, reverbMix, reverbEnabled: false,
      reverbRoom: 0.3, reverbDamp: 0.5, reverbMixVal: 0.0,
      compressor, compBypass, postComp, compEnabled: false,
      delayNode, delayFeedback, delayWet, delayDry, delayOut, delayEnabled: false,
      distWaveShaper, distWet, distDry, distOut, distEnabled: false,
    };

    this.chains.set(trackId, chain);

    // Wire into audio engine
    audioEngine.connectEffectsChain(trackId, input, output);

    return chain;
  }

  removeChain(trackId) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    audioEngine.disconnectEffectsChain(trackId);
    try {
      chain.input.disconnect();
      chain.output.disconnect();
    } catch(_) {}
    this.chains.delete(trackId);
  }

  getChain(trackId) { return this.chains.get(trackId) ?? null; }

  // ── EQ ───────────────────────────────────────────────────────────────────

  setEQBand(trackId, bandIndex, gainDb) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.eqFilters[bandIndex].gain.value = gainDb;
    if (this.selectedTrackId === trackId) this._redrawEQ();
  }

  setEQEnabled(trackId, enabled) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.eqEnabled = enabled;
    chain.eqFilters.forEach(f => {
      f.gain.value = enabled ? f.gain.value : 0;
    });
  }

  resetEQ() {
    const chain = this.chains.get(this.selectedTrackId);
    if (!chain) return;
    chain.eqFilters.forEach((f, i) => { f.gain.value = 0; });
    // Reset UI sliders
    const bandEls = document.querySelectorAll('.eq-band-gain');
    bandEls.forEach(el => { el.value = 0; });
    const valEls = document.querySelectorAll('.eq-band-value');
    valEls.forEach(el => { el.textContent = '0 dB'; });
    this._redrawEQ();
  }

  buildEQUI() {
    const container = document.getElementById('eq-bands');
    if (!container) return;
    container.innerHTML = '';
    this.EQ_BANDS.forEach((band, i) => {
      const div = document.createElement('div');
      div.className = 'eq-band';
      div.innerHTML = `
        <div class="eq-band-label">${band.label}</div>
        <input type="range" class="eq-band-gain"
               min="-18" max="18" step="0.5" value="0"
               data-band="${i}" orient="vertical">
        <div class="eq-band-value" id="eq-band-val-${i}">0 dB</div>`;
      container.appendChild(div);

      const slider = div.querySelector('input');
      slider.addEventListener('input', () => {
        const val = parseFloat(slider.value);
        document.getElementById(`eq-band-val-${i}`).textContent =
          (val >= 0 ? '+' : '') + val.toFixed(1) + ' dB';
        if (this.selectedTrackId) this.setEQBand(this.selectedTrackId, i, val);
      });
    });
  }

  // ── Reverb ────────────────────────────────────────────────────────────────

  setReverb(trackId, enabled, room, damp, mix) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.reverbEnabled = enabled;
    if (enabled) {
      chain.reverbConv.buffer = this._generateIR(audioEngine.ctx, room * 5, damp / 100);
      chain.reverbGain.gain.setTargetAtTime(mix / 100, audioEngine.ctx.currentTime, 0.05);
      chain.reverbDry.gain.setTargetAtTime(1 - mix / 200, audioEngine.ctx.currentTime, 0.05);
    } else {
      chain.reverbGain.gain.setTargetAtTime(0, audioEngine.ctx.currentTime, 0.05);
      chain.reverbDry.gain.setTargetAtTime(1, audioEngine.ctx.currentTime, 0.05);
    }
  }

  // ── Compressor ───────────────────────────────────────────────────────────

  setCompressor(trackId, enabled, threshold, ratio, attack, release, knee) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.compEnabled = enabled;
    const c = chain.compressor;
    const now = audioEngine.ctx.currentTime;
    if (enabled) {
      c.threshold.setTargetAtTime(threshold, now, 0.05);
      c.ratio.setTargetAtTime(ratio, now, 0.05);
      c.attack.setTargetAtTime(attack / 1000, now, 0.05);
      c.release.setTargetAtTime(release / 1000, now, 0.05);
      c.knee.setTargetAtTime(knee, now, 0.05);
    }
  }

  // ── Delay ────────────────────────────────────────────────────────────────

  setDelay(trackId, enabled, timeMs, feedback, mix) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.delayEnabled = enabled;
    const now = audioEngine.ctx.currentTime;
    chain.delayNode.delayTime.setTargetAtTime(timeMs / 100 * 2, now, 0.05);
    chain.delayFeedback.gain.setTargetAtTime(feedback / 100, now, 0.05);
    chain.delayWet.gain.setTargetAtTime(enabled ? mix / 100 : 0, now, 0.05);
    chain.delayDry.gain.setTargetAtTime(1, now, 0.05);
  }

  // ── Distortion ───────────────────────────────────────────────────────────

  setDistortion(trackId, enabled, drive, tone, mix) {
    const chain = this.chains.get(trackId);
    if (!chain) return;
    chain.distEnabled = enabled;
    const now = audioEngine.ctx.currentTime;
    chain.distWaveShaper.curve = this._makeDistortionCurve(enabled ? drive * 4 : 0);
    chain.distWet.gain.setTargetAtTime(enabled ? mix / 100 : 0, now, 0.05);
    chain.distDry.gain.setTargetAtTime(1, now, 0.05);
  }

  // ── UI binding ────────────────────────────────────────────────────────────

  bindEffectsUI() {
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('input', fn);
    };
    const bindCheck = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('change', fn);
    };
    const showVal = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };
    const val = id => parseFloat(document.getElementById(id)?.value ?? 0);

    const apply = () => {
      const tid = this.selectedTrackId;
      if (!tid) return;
      this.setReverb(tid,
        document.getElementById('fx-reverb-on')?.checked,
        val('fx-reverb-room'), val('fx-reverb-damp'), val('fx-reverb-mix'));
      this.setCompressor(tid,
        document.getElementById('fx-comp-on')?.checked,
        val('fx-comp-thresh'), val('fx-comp-ratio'),
        val('fx-comp-attack'), val('fx-comp-release'), val('fx-comp-knee'));
      this.setDelay(tid,
        document.getElementById('fx-delay-on')?.checked,
        val('fx-delay-time'), val('fx-delay-fb'), val('fx-delay-mix'));
      this.setDistortion(tid,
        document.getElementById('fx-dist-on')?.checked,
        val('fx-dist-drive'), val('fx-dist-tone'), val('fx-dist-mix'));
    };

    // Reverb
    bind('fx-reverb-room', () => { showVal('fx-reverb-room-v', val('fx-reverb-room')); apply(); });
    bind('fx-reverb-damp', () => { showVal('fx-reverb-damp-v', val('fx-reverb-damp')); apply(); });
    bind('fx-reverb-mix',  () => { showVal('fx-reverb-mix-v',  val('fx-reverb-mix'));  apply(); });
    bindCheck('fx-reverb-on', apply);

    // Compressor
    bind('fx-comp-thresh',  () => { showVal('fx-comp-thresh-v',  val('fx-comp-thresh') + ' dB'); apply(); });
    bind('fx-comp-ratio',   () => { showVal('fx-comp-ratio-v',   val('fx-comp-ratio') + ':1');   apply(); });
    bind('fx-comp-attack',  () => { showVal('fx-comp-attack-v',  val('fx-comp-attack') + 'ms');  apply(); });
    bind('fx-comp-release', () => { showVal('fx-comp-release-v', val('fx-comp-release') + 'ms'); apply(); });
    bind('fx-comp-knee',    () => { showVal('fx-comp-knee-v',    val('fx-comp-knee'));            apply(); });
    bindCheck('fx-comp-on', apply);

    // Delay
    bind('fx-delay-time', () => { showVal('fx-delay-time-v', (val('fx-delay-time') * 20) + 'ms'); apply(); });
    bind('fx-delay-fb',   () => { showVal('fx-delay-fb-v',   val('fx-delay-fb'));     apply(); });
    bind('fx-delay-mix',  () => { showVal('fx-delay-mix-v',  val('fx-delay-mix'));    apply(); });
    bindCheck('fx-delay-on', apply);

    // Distortion
    bind('fx-dist-drive', () => { showVal('fx-dist-drive-v', val('fx-dist-drive')); apply(); });
    bind('fx-dist-tone',  () => { showVal('fx-dist-tone-v',  val('fx-dist-tone'));  apply(); });
    bind('fx-dist-mix',   () => { showVal('fx-dist-mix-v',   val('fx-dist-mix'));   apply(); });
    bindCheck('fx-dist-on', apply);

    // EQ toggle
    bindCheck('eq-enabled', () => {
      if (this.selectedTrackId)
        this.setEQEnabled(this.selectedTrackId, document.getElementById('eq-enabled').checked);
      this._redrawEQ();
    });
  }

  selectTrack(trackId) {
    this.selectedTrackId = trackId;
    document.getElementById('eq-track-name').textContent = app?.getTrackName(trackId) ?? '—';
    document.getElementById('fx-track-name') && (document.getElementById('fx-track-name').textContent = app?.getTrackName(trackId) ?? '—');
    const chain = this.chains.get(trackId);
    if (!chain) return;

    // Update EQ sliders
    chain.eqFilters.forEach((f, i) => {
      const slider = document.querySelector(`.eq-band-gain[data-band="${i}"]`);
      const valEl = document.getElementById(`eq-band-val-${i}`);
      if (slider) slider.value = f.gain.value;
      if (valEl) valEl.textContent = (f.gain.value >= 0 ? '+' : '') + f.gain.value.toFixed(1) + ' dB';
    });

    document.getElementById('eq-enabled').checked = chain.eqEnabled;
    document.getElementById('fx-reverb-on').checked = chain.reverbEnabled;
    document.getElementById('fx-comp-on').checked = chain.compEnabled;
    document.getElementById('fx-delay-on').checked = chain.delayEnabled;
    document.getElementById('fx-dist-on').checked = chain.distEnabled;

    this._redrawEQ();
  }

  _redrawEQ() {
    const canvas = document.getElementById('eq-canvas');
    if (!canvas) return;
    const chain = this.chains.get(this.selectedTrackId);
    canvas.width = canvas.offsetWidth;
    canvas.height = canvas.offsetHeight;
    WaveformRenderer.drawEQ(canvas, chain?.eqFilters ?? [], audioEngine.ctx);
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  _generateIR(ctx, duration = 2, decay = 0.5) {
    const rate = ctx.sampleRate;
    const length = Math.floor(rate * duration);
    const impulse = ctx.createBuffer(2, length, rate);
    for (let c = 0; c < 2; c++) {
      const ch = impulse.getChannelData(c);
      for (let i = 0; i < length; i++) {
        ch[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay * 10);
      }
    }
    return impulse;
  }

  _makeDistortionCurve(amount) {
    const k = amount;
    const n = 256;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      if (k === 0) {
        curve[i] = x;
      } else {
        curve[i] = (3 + k) * x * 20 * (Math.PI / 180) / (Math.PI + k * Math.abs(x));
      }
    }
    return curve;
  }
}

const effectsChain = new EffectsChain();
