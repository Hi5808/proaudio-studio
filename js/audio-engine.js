'use strict';

class AudioEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.masterAnalyserL = null;
    this.masterAnalyserR = null;
    this.masterSplitter = null;

    this.trackNodes = new Map(); // trackId → { gain, panner, analyser, effectsIn, effectsOut }
    this.activeSources = [];     // { sourceNode, trackId, clipId }

    this.isPlaying = false;
    this.isRecording = false;
    this.playStartCtxTime = 0;   // ctx.currentTime when play() was called
    this.playStartPos = 0;       // project position (seconds) at play start
    this.loopEnabled = false;
    this.loopStart = 0;
    this.loopEnd = 0;

    this.animFrameId = null;
    this.onTimeUpdate = null;    // callback(positionSeconds)
    this.onPlayEnd = null;       // callback()

    this.mediaRecorder = null;
    this.recChunks = [];
    this.recStream = null;
    this.trainerAnalyser = null;
    this.trainerAnimId = null;
  }

  // ── Init ──────────────────────────────────────────────────────────────────

  async init() {
    this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    this.masterGain = this.ctx.createGain();
    this.masterGain.gain.value = 0.8;

    // Stereo metering
    this.masterSplitter = this.ctx.createChannelSplitter(2);
    this.masterAnalyserL = this.ctx.createAnalyser();
    this.masterAnalyserR = this.ctx.createAnalyser();
    this.masterAnalyserL.fftSize = 256;
    this.masterAnalyserR.fftSize = 256;

    this.masterGain.connect(this.masterSplitter);
    this.masterSplitter.connect(this.masterAnalyserL, 0);
    this.masterSplitter.connect(this.masterAnalyserR, 1);
    this.masterGain.connect(this.ctx.destination);
    return true;
  }

  async ensureCtx() {
    if (!this.ctx) await this.init();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  // ── Track nodes ───────────────────────────────────────────────────────────

  createTrackNodes(trackId) {
    if (!this.ctx) return null;

    const gain = this.ctx.createGain();
    gain.gain.value = 0.8;

    const panner = this.ctx.createStereoPanner();
    panner.pan.value = 0;

    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;

    // Effects insertion points (dry path: gain → panner → analyser → master)
    gain.connect(panner);
    panner.connect(analyser);
    analyser.connect(this.masterGain);

    const nodes = { gain, panner, analyser, effectsChain: null };
    this.trackNodes.set(trackId, nodes);
    return nodes;
  }

  removeTrackNodes(trackId) {
    const n = this.trackNodes.get(trackId);
    if (!n) return;
    try { n.gain.disconnect(); n.panner.disconnect(); n.analyser.disconnect(); } catch(_) {}
    this.trackNodes.delete(trackId);
  }

  setTrackVolume(trackId, val) {
    const n = this.trackNodes.get(trackId);
    if (n) n.gain.gain.setTargetAtTime(val, this.ctx?.currentTime ?? 0, 0.01);
  }

  setTrackPan(trackId, val) {
    const n = this.trackNodes.get(trackId);
    if (n) n.panner.pan.value = val;
  }

  setMasterVolume(val) {
    if (this.masterGain) this.masterGain.gain.setTargetAtTime(val, this.ctx?.currentTime ?? 0, 0.01);
  }

  // Plug an effects chain between the panner output and masterGain
  connectEffectsChain(trackId, inNode, outNode) {
    const n = this.trackNodes.get(trackId);
    if (!n) return;
    try { n.panner.disconnect(); n.analyser.disconnect(); } catch(_) {}
    n.panner.connect(inNode);
    outNode.connect(n.analyser);
    n.analyser.connect(this.masterGain);
  }

  disconnectEffectsChain(trackId) {
    const n = this.trackNodes.get(trackId);
    if (!n) return;
    try { n.panner.disconnect(); n.analyser.disconnect(); } catch(_) {}
    n.panner.connect(n.analyser);
    n.analyser.connect(this.masterGain);
  }

  // ── Playback ──────────────────────────────────────────────────────────────

  async play(tracks, position) {
    await this.ensureCtx();
    this.stopSources();

    this.isPlaying = true;
    this.playStartPos = position;
    this.playStartCtxTime = this.ctx.currentTime;

    const now = this.ctx.currentTime;

    for (const track of tracks) {
      if (track.muted) continue;
      const nodes = this.trackNodes.get(track.id);
      if (!nodes) continue;

      for (const clip of track.clips) {
        const clipEnd = clip.startTime + clip.duration;
        if (clipEnd <= position) continue; // already past
        if (!clip.audioBuffer) continue;

        const src = this.ctx.createBufferSource();
        src.buffer = clip.audioBuffer;

        // Connect source to track gain
        src.connect(nodes.gain);

        let startDelay = clip.startTime - position;  // how long from now until clip starts
        let bufOffset = clip.offset ?? 0;            // where in the audio file to start reading

        if (startDelay < 0) {
          // Clip already started; jump into it
          bufOffset += -startDelay;
          startDelay = 0;
        }

        const clipDuration = clip.duration - (position - clip.startTime > 0 ? position - clip.startTime : 0);
        if (clipDuration <= 0) continue;

        src.start(now + startDelay, bufOffset, clipDuration);
        src.onended = () => {
          this.activeSources = this.activeSources.filter(s => s.src !== src);
        };
        this.activeSources.push({ src, trackId: track.id, clipId: clip.id });
      }
    }

    this._startAnimLoop();
  }

  stopSources() {
    for (const { src } of this.activeSources) {
      try { src.stop(0); } catch(_) {}
    }
    this.activeSources = [];
  }

  stop() {
    if (this.animFrameId) { cancelAnimationFrame(this.animFrameId); this.animFrameId = null; }
    this.stopSources();
    this.isPlaying = false;
  }

  pause() {
    if (!this.isPlaying) return;
    this.playStartPos = this.getCurrentTime();
    this.stop();
    this.isPlaying = false;
  }

  seek(position) {
    this.playStartPos = position;
    this.playStartCtxTime = this.ctx?.currentTime ?? 0;
  }

  getCurrentTime() {
    if (!this.ctx || !this.isPlaying) return this.playStartPos;
    return this.playStartPos + (this.ctx.currentTime - this.playStartCtxTime);
  }

  _startAnimLoop() {
    const tick = () => {
      if (!this.isPlaying) return;
      const t = this.getCurrentTime();
      if (this.onTimeUpdate) this.onTimeUpdate(t);

      if (this.loopEnabled && t >= this.loopEnd) {
        // TODO: loop playback
      }

      this.animFrameId = requestAnimationFrame(tick);
    };
    this.animFrameId = requestAnimationFrame(tick);
  }

  // ── Recording ─────────────────────────────────────────────────────────────

  async startRecording() {
    await this.ensureCtx();
    if (!this.recStream) {
      this.recStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    this.recChunks = [];
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    this.mediaRecorder = new MediaRecorder(this.recStream, { mimeType });
    this.mediaRecorder.ondataavailable = e => { if (e.data.size > 0) this.recChunks.push(e.data); };
    this.mediaRecorder.start(100);
    this.isRecording = true;
  }

  async stopRecording() {
    return new Promise((resolve, reject) => {
      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') {
        resolve(null); return;
      }
      this.mediaRecorder.onstop = async () => {
        try {
          const blob = new Blob(this.recChunks, { type: this.mediaRecorder.mimeType });
          const ab = await blob.arrayBuffer();
          const audioBuffer = await this.ctx.decodeAudioData(ab);
          this.isRecording = false;
          resolve(audioBuffer);
        } catch(e) { reject(e); }
      };
      this.mediaRecorder.stop();
    });
  }

  // ── Trainer recording (with live waveform) ────────────────────────────────

  async startTrainerRecording(canvas) {
    await this.ensureCtx();
    if (!this.recStream) {
      this.recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    const srcNode = this.ctx.createMediaStreamSource(this.recStream);
    this.trainerAnalyser = this.ctx.createAnalyser();
    this.trainerAnalyser.fftSize = 1024;
    srcNode.connect(this.trainerAnalyser);

    this.recChunks = [];
    const mm = new MediaRecorder(this.recStream);
    mm.ondataavailable = e => { if (e.data.size > 0) this.recChunks.push(e.data); };
    mm.start(100);
    this.mediaRecorder = mm;

    const ctx2d = canvas.getContext('2d');
    const buf = new Float32Array(this.trainerAnalyser.fftSize);
    const drawTrainer = () => {
      if (!this.isRecording) return;
      this.trainerAnalyser.getFloatTimeDomainData(buf);
      const W = canvas.width, H = canvas.height;
      ctx2d.clearRect(0, 0, W, H);
      ctx2d.fillStyle = '#0d0d14';
      ctx2d.fillRect(0, 0, W, H);
      ctx2d.strokeStyle = '#e94560';
      ctx2d.lineWidth = 1.5;
      ctx2d.beginPath();
      const step = W / buf.length;
      for (let i = 0; i < buf.length; i++) {
        const x = i * step;
        const y = (1 - (buf[i] + 1) / 2) * H;
        i === 0 ? ctx2d.moveTo(x, y) : ctx2d.lineTo(x, y);
      }
      ctx2d.stroke();
      this.trainerAnimId = requestAnimationFrame(drawTrainer);
    };
    this.isRecording = true;
    drawTrainer();
  }

  async stopTrainerRecording() {
    if (this.trainerAnimId) { cancelAnimationFrame(this.trainerAnimId); this.trainerAnimId = null; }
    this.isRecording = false;
    return this.stopRecording();
  }

  // ── File decoding ─────────────────────────────────────────────────────────

  async decodeFile(file) {
    await this.ensureCtx();
    const ab = await file.arrayBuffer();
    return this.ctx.decodeAudioData(ab);
  }

  async decodeArrayBuffer(ab) {
    await this.ensureCtx();
    return this.ctx.decodeAudioData(ab);
  }

  // ── Meter data ────────────────────────────────────────────────────────────

  getMasterLevels() {
    if (!this.masterAnalyserL) return { l: 0, r: 0 };
    const dataL = new Float32Array(this.masterAnalyserL.fftSize);
    const dataR = new Float32Array(this.masterAnalyserR.fftSize);
    this.masterAnalyserL.getFloatTimeDomainData(dataL);
    this.masterAnalyserR.getFloatTimeDomainData(dataR);
    const rms = data => {
      let s = 0;
      for (let i = 0; i < data.length; i++) s += data[i] * data[i];
      return Math.sqrt(s / data.length);
    };
    return { l: rms(dataL), r: rms(dataR) };
  }

  getTrackLevel(trackId) {
    const n = this.trackNodes.get(trackId);
    if (!n) return 0;
    const data = new Float32Array(n.analyser.fftSize);
    n.analyser.getFloatTimeDomainData(data);
    let s = 0;
    for (let i = 0; i < data.length; i++) s += data[i] * data[i];
    return Math.sqrt(s / data.length);
  }

  getSpectrumData() {
    if (!this.masterAnalyserL) return null;
    const size = this.masterAnalyserL.frequencyBinCount;
    const freqL = new Uint8Array(size);
    const freqR = new Uint8Array(size);
    this.masterAnalyserL.getByteFrequencyData(freqL);
    this.masterAnalyserR.getByteFrequencyData(freqR);
    return { freqL, freqR, size };
  }
}

// Global singleton
const audioEngine = new AudioEngine();
