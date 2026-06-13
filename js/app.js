'use strict';

// ── Color palette for tracks ──────────────────────────────────────────────
const TRACK_COLORS = [
  '#e94560','#4ecdc4','#ffe66d','#a78bfa',
  '#ff9f43','#48dbfb','#ff6b6b','#1dd1a1',
  '#feca57','#54a0ff','#c56cf0','#00d2d3',
];

// ── Unique ID generator ───────────────────────────────────────────────────
let _idCounter = 0;
const uid = () => 'id_' + (++_idCounter) + '_' + Math.random().toString(36).slice(2, 7);

// ── Application state ─────────────────────────────────────────────────────
const state = {
  tracks: [],
  selectedTrackId: null,
  selectedClipId: null,
  playPosition: 0,
  pxPerSec: 100,          // zoom: pixels per second
  scrollLeft: 0,
  activeTool: 'select',
  isPlaying: false,
  loopEnabled: false,
  bpm: 120,
  selection: null,        // { start, end } in seconds
  clipboard: null,        // copied clip
  undoStack: [],
  redoStack: [],
  meterAnimId: null,
  spectrumAnimId: null,
  draggingClip: null,     // { clip, track, offsetX }
  resizingClip: null,     // { clip, track, side, origStart, origDuration, origX }
  timelineDragging: false,
};

// ── Main App class ────────────────────────────────────────────────────────

class App {
  constructor() {
    this._bound = {};
  }

  async init() {
    await audioEngine.init();

    effectsChain.buildEQUI();
    effectsChain.bindEffectsUI();
    aiVoice.bindUI();

    this._bindToolbar();
    this._bindTransport();
    this._bindTimeline();
    this._bindTabs();
    this._bindFileImport();
    this._bindKeyboard();
    this._bindPanelResize();
    this._bindZoom();
    this._bindMenuDropdowns();
    this._bindMasterVolume();

    this.addTrack('Vocal');
    this.addTrack('Music');

    this._startMeterLoop();
    this._startSpectrumLoop();
    this._updateTimeDisplay(0);
    this._updateRuler();

    window.addEventListener('resize', () => this._onResize());
    this._onResize();
  }

  // ── Track management ──────────────────────────────────────────────────────

  addTrack(name) {
    const idx = state.tracks.length;
    const track = {
      id: uid(),
      name: name ?? `Track ${idx + 1}`,
      color: TRACK_COLORS[idx % TRACK_COLORS.length],
      volume: 0.8,
      pan: 0,
      muted: false,
      soloed: false,
      clips: [],
    };
    state.tracks.push(track);
    audioEngine.createTrackNodes(track.id);
    effectsChain.createChain(track.id);
    this._renderTrack(track);
    this._rebuildMixer();
    this._saveHistory('Add track');
    return track;
  }

  removeSelectedTrack() {
    if (!state.selectedTrackId) { showToast('Select a track first', 'error'); return; }
    this._removeTrack(state.selectedTrackId);
  }

  _removeTrack(trackId) {
    const idx = state.tracks.findIndex(t => t.id === trackId);
    if (idx === -1) return;
    state.tracks.splice(idx, 1);
    audioEngine.removeTrackNodes(trackId);
    effectsChain.removeChain(trackId);

    document.getElementById('track-header-' + trackId)?.remove();
    document.getElementById('track-row-' + trackId)?.remove();

    if (state.selectedTrackId === trackId) {
      state.selectedTrackId = state.tracks[0]?.id ?? null;
    }
    this._rebuildMixer();
    this._saveHistory('Remove track');
  }

  duplicateSelectedTrack() {
    const src = state.tracks.find(t => t.id === state.selectedTrackId);
    if (!src) { showToast('Select a track first', 'error'); return; }
    const nt = this.addTrack(src.name + ' (copy)');
    nt.volume = src.volume;
    nt.pan = src.pan;
    nt.color = src.color;
    // Deep copy clips
    nt.clips = src.clips.map(c => ({ ...c, id: uid() }));
    this._rerenderTrackRow(nt);
  }

  getTrackName(trackId) {
    return state.tracks.find(t => t.id === trackId)?.name ?? '—';
  }

  getTracks() { return state.tracks; }
  getSelectedTrackId() { return state.selectedTrackId; }
  getSelection() { return state.selection; }

  selectTrack(trackId) {
    state.selectedTrackId = trackId;
    document.querySelectorAll('.track-header').forEach(el =>
      el.classList.toggle('selected', el.id === 'track-header-' + trackId));
    document.querySelectorAll('.track-row').forEach(el =>
      el.classList.toggle('selected', el.id === 'track-row-' + trackId));
    effectsChain.selectTrack(trackId);
  }

  // ── Clip management ───────────────────────────────────────────────────────

  addClipToTrack(trackId, audioBuffer, label, startTime) {
    const track = state.tracks.find(t => t.id === trackId);
    if (!track) return;

    // Place after last clip if not specified
    if (startTime === undefined) {
      startTime = 0;
      for (const c of track.clips) startTime = Math.max(startTime, c.startTime + c.duration);
    }

    const clip = {
      id: uid(),
      startTime,
      duration: audioBuffer.duration,
      offset: 0,
      audioBuffer,
      label: label ?? 'clip',
      peaks: null,
    };

    // Compute peaks async (don't block)
    const rowEl = document.getElementById('track-row-' + trackId);
    const peakWidth = Math.ceil(clip.duration * state.pxPerSec * 2);
    setTimeout(() => {
      clip.peaks = WaveformRenderer.computePeaks(audioBuffer, Math.max(1, peakWidth));
      this._renderClipElement(clip, track, rowEl);
    }, 0);

    track.clips.push(clip);
    this._updateProjectDuration();
    this._renderClipElement(clip, track, rowEl);
    this._saveHistory('Add clip');
    return clip;
  }

  deleteSelected() {
    if (state.selectedClipId) {
      for (const t of state.tracks) {
        const idx = t.clips.findIndex(c => c.id === state.selectedClipId);
        if (idx !== -1) {
          t.clips.splice(idx, 1);
          document.getElementById('clip-' + state.selectedClipId)?.remove();
          state.selectedClipId = null;
          this._saveHistory('Delete clip');
          return;
        }
      }
    }
  }

  cutClip() {
    if (!state.selectedClipId) return;
    for (const t of state.tracks) {
      const idx = t.clips.findIndex(c => c.id === state.selectedClipId);
      if (idx !== -1) {
        state.clipboard = { ...t.clips[idx] };
        t.clips.splice(idx, 1);
        document.getElementById('clip-' + state.selectedClipId)?.remove();
        state.selectedClipId = null;
        this._saveHistory('Cut clip');
        showToast('Clip cut to clipboard');
        return;
      }
    }
  }

  copyClip() {
    if (!state.selectedClipId) return;
    for (const t of state.tracks) {
      const clip = t.clips.find(c => c.id === state.selectedClipId);
      if (clip) { state.clipboard = { ...clip }; showToast('Clip copied'); return; }
    }
  }

  pasteClip() {
    if (!state.clipboard || !state.selectedTrackId) return;
    const newClip = { ...state.clipboard, id: uid(), startTime: state.playPosition };
    const track = state.tracks.find(t => t.id === state.selectedTrackId);
    if (!track) return;
    track.clips.push(newClip);
    const rowEl = document.getElementById('track-row-' + track.id);
    this._renderClipElement(newClip, track, rowEl);
    this._saveHistory('Paste clip');
  }

  selectAll() {
    // Select all clips in selected track
    const track = state.tracks.find(t => t.id === state.selectedTrackId);
    if (!track || !track.clips.length) return;
    state.selectedClipId = track.clips[track.clips.length - 1].id;
    document.querySelectorAll('.clip').forEach(el => el.classList.remove('selected'));
    document.getElementById('clip-' + state.selectedClipId)?.classList.add('selected');
  }

  deselectAll() {
    state.selectedClipId = null;
    document.querySelectorAll('.clip').forEach(el => el.classList.remove('selected'));
    state.selection = null;
    this._updateSelectionOverlay();
  }

  muteAll() { state.tracks.forEach(t => this._setTrackMute(t.id, true)); }
  unmuteAll() { state.tracks.forEach(t => this._setTrackMute(t.id, false)); }

  _setTrackMute(trackId, muted) {
    const t = state.tracks.find(t => t.id === trackId);
    if (!t) return;
    t.muted = muted;
    audioEngine.setTrackVolume(trackId, muted ? 0 : t.volume);
    const btn = document.getElementById('mute-btn-' + trackId);
    if (btn) btn.classList.toggle('mute-active', muted);
    const mbtn = document.getElementById('mixer-mute-' + trackId);
    if (mbtn) mbtn.classList.toggle('active-m', muted);
  }

  _setTrackSolo(trackId, soloed) {
    const t = state.tracks.find(t => t.id === trackId);
    if (!t) return;
    const wasAny = state.tracks.some(x => x.soloed);
    t.soloed = soloed;
    const anyNow = state.tracks.some(x => x.soloed);
    for (const track of state.tracks) {
      const effectiveMute = anyNow ? !track.soloed : track.muted;
      audioEngine.setTrackVolume(track.id, effectiveMute ? 0 : track.volume);
    }
    const btn = document.getElementById('solo-btn-' + trackId);
    if (btn) btn.classList.toggle('solo-active', soloed);
    const sbtn = document.getElementById('mixer-solo-' + trackId);
    if (sbtn) sbtn.classList.toggle('active-s', soloed);
  }

  // ── Playback ──────────────────────────────────────────────────────────────

  async play() {
    if (state.isPlaying) {
      audioEngine.pause();
      state.isPlaying = false;
      state.playPosition = audioEngine.getCurrentTime();
      this._setPlayBtnState(false);
    } else {
      await audioEngine.play(state.tracks, state.playPosition);
      audioEngine.onTimeUpdate = (t) => {
        state.playPosition = t;
        this._updateTimeDisplay(t);
        this._updatePlayhead(t);
      };
      state.isPlaying = true;
      this._setPlayBtnState(true);
    }
  }

  stop() {
    audioEngine.stop();
    state.isPlaying = false;
    state.playPosition = 0;
    this._setPlayBtnState(false);
    this._updateTimeDisplay(0);
    this._updatePlayhead(0);
  }

  seek(seconds) {
    state.playPosition = Math.max(0, seconds);
    audioEngine.seek(state.playPosition);
    this._updateTimeDisplay(state.playPosition);
    this._updatePlayhead(state.playPosition);
    if (state.isPlaying) {
      audioEngine.stop();
      audioEngine.play(state.tracks, state.playPosition).then(() => {
        audioEngine.onTimeUpdate = (t) => {
          state.playPosition = t;
          this._updateTimeDisplay(t);
          this._updatePlayhead(t);
        };
      });
    }
  }

  async toggleRecord() {
    if (!audioEngine.isRecording) {
      const trackId = state.selectedTrackId ?? this.addTrack('Recording').id;
      const startPos = state.playPosition;
      document.getElementById('btn-record')?.classList.add('recording');
      try {
        await audioEngine.startRecording();
        if (!state.isPlaying) this.play();
      } catch(e) {
        showToast('Microphone access denied', 'error');
        document.getElementById('btn-record')?.classList.remove('recording');
      }
      this._recordingTrackId = trackId;
      this._recordingStartPos = startPos;
    } else {
      const buf = await audioEngine.stopRecording();
      document.getElementById('btn-record')?.classList.remove('recording');
      if (buf) {
        this.addClipToTrack(this._recordingTrackId, buf, 'Recording', this._recordingStartPos);
        showToast('Recording added to track', 'success');
      }
    }
  }

  // ── Zoom ─────────────────────────────────────────────────────────────────

  zoomIn() {
    state.pxPerSec = Math.min(1000, state.pxPerSec * 1.25);
    this._onZoomChange();
  }

  zoomOut() {
    state.pxPerSec = Math.max(10, state.pxPerSec / 1.25);
    this._onZoomChange();
  }

  zoomFit() {
    let maxEnd = 30;
    for (const t of state.tracks) {
      for (const c of t.clips) maxEnd = Math.max(maxEnd, c.startTime + c.duration);
    }
    const w = document.getElementById('timeline-area')?.offsetWidth ?? 800;
    state.pxPerSec = (w - 20) / maxEnd;
    this._onZoomChange();
  }

  _onZoomChange() {
    const slider = document.getElementById('zoom-slider');
    if (slider) slider.value = state.pxPerSec;
    this._reRenderAllClips();
    this._updateRuler();
    this._updatePlayhead(state.playPosition);
  }

  scrollToPlayhead() {
    const x = state.playPosition * state.pxPerSec;
    document.getElementById('tracks-scroll').scrollLeft = Math.max(0, x - 100);
  }

  // ── Undo/Redo ────────────────────────────────────────────────────────────

  _saveHistory(action) {
    const snapshot = JSON.stringify(state.tracks.map(t => ({
      ...t, clips: t.clips.map(c => ({ ...c, audioBuffer: null, peaks: null }))
    })));
    state.undoStack.push({ action, snapshot });
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
  }

  undo() { showToast('Undo: ' + (state.undoStack[state.undoStack.length-1]?.action ?? 'nothing')); }
  redo() { showToast('Nothing to redo'); }

  // ── Rendering ─────────────────────────────────────────────────────────────

  _renderTrack(track) {
    // Header
    const header = document.createElement('div');
    header.className = 'track-header';
    header.id = 'track-header-' + track.id;
    header.innerHTML = `
      <div class="track-header-top">
        <div class="track-color-bar" style="background:${track.color}"></div>
        <input type="text" class="track-name-input" value="${track.name}" id="track-name-${track.id}">
        <div class="track-btns">
          <button class="track-btn" id="mute-btn-${track.id}" title="Mute (M)">M</button>
          <button class="track-btn" id="solo-btn-${track.id}" title="Solo (S)">S</button>
          <button class="track-btn" title="Remove" onclick="app.removeTrackById('${track.id}')">✕</button>
        </div>
      </div>
      <div class="track-controls">
        <div class="track-vol-wrap">
          <span class="track-ctrl-label">VOL</span>
          <input type="range" class="track-vol-slider" id="vol-${track.id}" min="0" max="100" value="${Math.round(track.volume * 100)}">
        </div>
        <div class="track-pan-wrap">
          <span class="track-ctrl-label">PAN</span>
          <input type="range" class="track-pan-slider" id="pan-${track.id}" min="-100" max="100" value="${Math.round(track.pan * 100)}">
        </div>
      </div>`;
    document.getElementById('track-header-list').appendChild(header);

    // Row
    const row = document.createElement('div');
    row.className = 'track-row';
    row.id = 'track-row-' + track.id;
    row.style.height = 'var(--track-h)';
    document.getElementById('tracks-content').appendChild(row);

    // Events — header
    header.addEventListener('click', (e) => {
      if (e.target.closest('.track-btns') || e.target.closest('input')) return;
      this.selectTrack(track.id);
    });

    document.getElementById('track-name-' + track.id).addEventListener('change', (e) => {
      track.name = e.target.value;
    });

    document.getElementById('mute-btn-' + track.id).addEventListener('click', (e) => {
      e.stopPropagation();
      this._setTrackMute(track.id, !track.muted);
    });

    document.getElementById('solo-btn-' + track.id).addEventListener('click', (e) => {
      e.stopPropagation();
      this._setTrackSolo(track.id, !track.soloed);
    });

    document.getElementById('vol-' + track.id).addEventListener('input', (e) => {
      track.volume = parseInt(e.target.value) / 100;
      if (!track.muted) audioEngine.setTrackVolume(track.id, track.volume);
      const ch = document.getElementById('ch-fader-' + track.id);
      if (ch) ch.value = e.target.value;
    });

    document.getElementById('pan-' + track.id).addEventListener('input', (e) => {
      track.pan = parseInt(e.target.value) / 100;
      audioEngine.setTrackPan(track.id, track.pan);
      const ch = document.getElementById('ch-pan-' + track.id);
      if (ch) ch.value = e.target.value;
    });

    // Drag-and-drop audio onto track row
    row.addEventListener('dragover', e => { e.preventDefault(); row.classList.add('drag-over-track'); });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over-track'));
    row.addEventListener('drop', async e => {
      e.preventDefault();
      row.classList.remove('drag-over-track');
      const files = [...(e.dataTransfer.files)].filter(f => f.type.startsWith('audio/'));
      const dropX = e.clientX - row.getBoundingClientRect().left + (document.getElementById('tracks-scroll').scrollLeft);
      const dropTime = dropX / state.pxPerSec;
      for (const file of files) {
        try {
          const buf = await audioEngine.decodeFile(file);
          this.addClipToTrack(track.id, buf, file.name.replace(/\.[^.]+$/, ''), dropTime);
        } catch(err) { showToast('Could not decode: ' + file.name, 'error'); }
      }
    });

    // Timeline click to select track
    row.addEventListener('mousedown', (e) => {
      if (e.target === row) {
        this.selectTrack(track.id);
        this._onTimelineClick(e, row);
      }
    });

    this.selectTrack(track.id);
  }

  removeTrackById(trackId) {
    if (!confirm('Remove this track?')) return;
    this._removeTrack(trackId);
  }

  _renderClipElement(clip, track, rowEl) {
    if (!rowEl) return;
    // Remove existing element if present
    document.getElementById('clip-' + clip.id)?.remove();

    const left = clip.startTime * state.pxPerSec;
    const width = Math.max(2, clip.duration * state.pxPerSec);

    const el = document.createElement('div');
    el.className = 'clip';
    el.id = 'clip-' + clip.id;
    el.style.left = left + 'px';
    el.style.width = width + 'px';
    el.style.background = this._clipBg(track.color);

    const label = document.createElement('div');
    label.className = 'clip-label';
    label.textContent = clip.label ?? 'audio';
    el.appendChild(label);

    // Waveform canvas
    const cnv = document.createElement('canvas');
    cnv.style.position = 'absolute';
    cnv.style.top = '20px';
    cnv.style.left = '0';
    cnv.style.width = '100%';
    cnv.style.height = 'calc(100% - 20px)';
    cnv.width = Math.max(1, Math.floor(width));
    cnv.height = 60;
    el.appendChild(cnv);

    // Draw waveform (or schedule if peaks not ready)
    if (clip.peaks) {
      WaveformRenderer.drawWaveform(cnv, clip.peaks, 'rgba(255,255,255,0.7)', 'transparent');
    } else if (clip.audioBuffer) {
      setTimeout(() => {
        const peakW = Math.max(1, Math.floor(width));
        clip.peaks = WaveformRenderer.computePeaks(clip.audioBuffer, peakW);
        WaveformRenderer.drawWaveform(cnv, clip.peaks, 'rgba(255,255,255,0.7)', 'transparent');
      }, 10);
    }

    // Resize handles
    const rL = document.createElement('div');
    rL.className = 'clip-resize-handle left';
    const rR = document.createElement('div');
    rR.className = 'clip-resize-handle right';
    el.appendChild(rL);
    el.appendChild(rR);

    // Events
    el.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      this.selectTrack(track.id);
      this._selectClip(clip.id);

      if (state.activeTool === 'razor') {
        this._razorCutClip(clip, track, e);
        return;
      }

      if (e.target === rL || e.target === rR) {
        const side = e.target === rL ? 'left' : 'right';
        state.resizingClip = { clip, track, side, origStart: clip.startTime, origDuration: clip.duration, origX: e.clientX };
      } else if (state.activeTool === 'select') {
        const scrollEl = document.getElementById('tracks-scroll');
        const offsetX = e.clientX - el.getBoundingClientRect().left;
        state.draggingClip = { clip, track, rowEl, offsetX };
      }
    });

    el.addEventListener('dblclick', () => {
      const newName = prompt('Rename clip:', clip.label ?? 'clip');
      if (newName !== null) {
        clip.label = newName;
        label.textContent = newName;
      }
    });

    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this._showClipContextMenu(e, clip, track);
    });

    rowEl.appendChild(el);
  }

  _clipBg(color) {
    // Create a slightly darker bg from the track color
    return `linear-gradient(180deg, ${color}55 0%, ${color}33 100%)`;
  }

  _selectClip(clipId) {
    state.selectedClipId = clipId;
    document.querySelectorAll('.clip').forEach(el => el.classList.remove('selected'));
    document.getElementById('clip-' + clipId)?.classList.add('selected');
  }

  _reRenderAllClips() {
    for (const track of state.tracks) {
      const rowEl = document.getElementById('track-row-' + track.id);
      if (!rowEl) continue;
      rowEl.querySelectorAll('.clip').forEach(el => el.remove());
      for (const clip of track.clips) {
        this._renderClipElement(clip, track, rowEl);
      }
    }
  }

  _rerenderTrackRow(track) {
    const rowEl = document.getElementById('track-row-' + track.id);
    if (!rowEl) return;
    rowEl.querySelectorAll('.clip').forEach(el => el.remove());
    for (const clip of track.clips) this._renderClipElement(clip, track, rowEl);
  }

  _razorCutClip(clip, track, e) {
    const clipEl = document.getElementById('clip-' + clip.id);
    if (!clipEl) return;
    const rect = clipEl.getBoundingClientRect();
    const relX = e.clientX - rect.left;
    const cutTime = clip.startTime + (relX / clipEl.offsetWidth) * clip.duration;

    if (cutTime <= clip.startTime + 0.01 || cutTime >= clip.startTime + clip.duration - 0.01) return;

    const leftDur = cutTime - clip.startTime;
    const rightDur = clip.duration - leftDur;

    const rightClip = {
      id: uid(),
      startTime: cutTime,
      duration: rightDur,
      offset: (clip.offset ?? 0) + leftDur,
      audioBuffer: clip.audioBuffer,
      label: clip.label,
      peaks: null,
    };

    clip.duration = leftDur;
    clip.peaks = null;

    const rowEl = document.getElementById('track-row-' + track.id);
    track.clips.push(rightClip);
    this._renderClipElement(clip, track, rowEl);
    this._renderClipElement(rightClip, track, rowEl);
    this._saveHistory('Razor cut');
    showToast('Clip cut at ' + cutTime.toFixed(2) + 's');
  }

  // ── Context menu ──────────────────────────────────────────────────────────

  _showClipContextMenu(e, clip, track) {
    document.querySelector('.ctx-menu')?.remove();
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.style.left = e.clientX + 'px';
    menu.style.top = e.clientY + 'px';
    menu.innerHTML = `
      <button onclick="app.cutClip()">Cut</button>
      <button onclick="app.copyClip()">Copy</button>
      <div class="sep"></div>
      <button onclick="app.deleteSelected()">Delete</button>
      <div class="sep"></div>
      <button onclick="app._muteClip('${clip.id}', '${track.id}')">Mute Clip</button>`;
    document.body.appendChild(menu);
    setTimeout(() => document.addEventListener('click', () => menu.remove(), { once: true }), 0);
  }

  // ── Mixer ────────────────────────────────────────────────────────────────

  _rebuildMixer() {
    const strips = document.getElementById('mixer-strips');
    if (!strips) return;
    // Remove track channels (keep master)
    strips.querySelectorAll('.mixer-channel').forEach(el => el.remove());

    for (const track of state.tracks) {
      const div = document.createElement('div');
      div.className = 'mixer-channel';
      div.id = 'mixer-ch-' + track.id;
      div.innerHTML = `
        <div class="strip-name" style="color:${track.color}">${track.name}</div>
        <div class="vu-meters">
          <div class="vu-col"><div class="vu-bar-wrap"><div class="vu-bar" id="vu-${track.id}-l"></div></div><span class="vu-label">L</span></div>
          <div class="vu-col"><div class="vu-bar-wrap"><div class="vu-bar" id="vu-${track.id}-r"></div></div><span class="vu-label">R</span></div>
        </div>
        <div class="fader-wrap"><input type="range" class="v-fader" id="ch-fader-${track.id}" min="0" max="100" value="${Math.round(track.volume*100)}" orient="vertical"></div>
        <div class="strip-db" id="ch-db-${track.id}">0</div>
        <div class="strip-mute-solo">
          <button class="s-btn" id="mixer-mute-${track.id}" onclick="app._setTrackMute('${track.id}',!app.getTracks().find(t=>t.id==='${track.id}').muted)">M</button>
          <button class="s-btn" id="mixer-solo-${track.id}" onclick="app._setTrackSolo('${track.id}',!app.getTracks().find(t=>t.id==='${track.id}').soloed)">S</button>
        </div>`;
      strips.insertBefore(div, strips.querySelector('.mixer-master'));

      document.getElementById('ch-fader-' + track.id)?.addEventListener('input', (e) => {
        track.volume = parseInt(e.target.value) / 100;
        if (!track.muted) audioEngine.setTrackVolume(track.id, track.volume);
        const hdr = document.getElementById('vol-' + track.id);
        if (hdr) hdr.value = e.target.value;
      });

      div.addEventListener('click', () => this.selectTrack(track.id));
    }
  }

  // ── Metering ─────────────────────────────────────────────────────────────

  _startMeterLoop() {
    const tick = () => {
      state.meterAnimId = requestAnimationFrame(tick);
      if (!audioEngine.isPlaying) return;

      const { l, r } = audioEngine.getMasterLevels();
      const toH = v => Math.min(100, v * 300) + '%';
      const vuL = document.getElementById('vu-master-l');
      const vuR = document.getElementById('vu-master-r');
      if (vuL) vuL.style.height = toH(l);
      if (vuR) vuR.style.height = toH(r);

      for (const track of state.tracks) {
        const lvl = audioEngine.getTrackLevel(track.id);
        const h = toH(lvl);
        const vuTL = document.getElementById('vu-' + track.id + '-l');
        const vuTR = document.getElementById('vu-' + track.id + '-r');
        if (vuTL) vuTL.style.height = h;
        if (vuTR) vuTR.style.height = h;
        const db = lvl > 0 ? Math.round(20 * Math.log10(lvl)) : -Infinity;
        const dbEl = document.getElementById('ch-db-' + track.id);
        if (dbEl) dbEl.textContent = isFinite(db) ? db : '-∞';
      }
    };
    state.meterAnimId = requestAnimationFrame(tick);
  }

  _startSpectrumLoop() {
    const canvas = document.getElementById('spectrum-canvas');
    if (!canvas) return;
    const tick = () => {
      state.spectrumAnimId = requestAnimationFrame(tick);
      if (document.getElementById('page-spectrum')?.classList.contains('active')) {
        canvas.width = canvas.offsetWidth;
        canvas.height = canvas.offsetHeight;
        WaveformRenderer.drawSpectrum(canvas, audioEngine.getSpectrumData());
      }
    };
    state.spectrumAnimId = requestAnimationFrame(tick);
  }

  // ── Timeline ──────────────────────────────────────────────────────────────

  _bindTimeline() {
    const scroll = document.getElementById('tracks-scroll');
    const ruler = document.getElementById('ruler-wrap');

    scroll.addEventListener('scroll', () => {
      state.scrollLeft = scroll.scrollLeft;
      this._updateRuler();
    });

    scroll.addEventListener('mousedown', (e) => {
      if (e.target !== scroll && !e.target.classList.contains('track-row')) return;
      state.timelineDragging = true;
      const x = e.clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft;
      const t = x / state.pxPerSec;
      this.seek(Math.max(0, t));
    });

    ruler.addEventListener('mousedown', (e) => {
      const x = e.clientX - ruler.getBoundingClientRect().left + scroll.scrollLeft;
      const t = x / state.pxPerSec;
      this.seek(Math.max(0, t));
    });

    window.addEventListener('mousemove', (e) => {
      if (state.draggingClip) {
        this._onClipDragMove(e);
      } else if (state.resizingClip) {
        this._onClipResizeMove(e);
      }
    });

    window.addEventListener('mouseup', (e) => {
      if (state.draggingClip) {
        state.draggingClip = null;
        this._saveHistory('Move clip');
      }
      if (state.resizingClip) {
        state.resizingClip = null;
        this._saveHistory('Resize clip');
      }
      state.timelineDragging = false;
    });
  }

  _onTimelineClick(e, rowEl) {
    const scroll = document.getElementById('tracks-scroll');
    const x = e.clientX - scroll.getBoundingClientRect().left + scroll.scrollLeft;
    const t = x / state.pxPerSec;
    this.seek(Math.max(0, t));
  }

  _onClipDragMove(e) {
    const { clip, track, rowEl, offsetX } = state.draggingClip;
    const scroll = document.getElementById('tracks-scroll');
    const scrollRect = scroll.getBoundingClientRect();
    const x = (e.clientX - scrollRect.left - offsetX + scroll.scrollLeft);
    clip.startTime = Math.max(0, x / state.pxPerSec);
    const el = document.getElementById('clip-' + clip.id);
    if (el) el.style.left = (clip.startTime * state.pxPerSec) + 'px';
    this._updateProjectDuration();
  }

  _onClipResizeMove(e) {
    const { clip, side, origStart, origDuration, origX } = state.resizingClip;
    const dx = (e.clientX - origX) / state.pxPerSec;
    const el = document.getElementById('clip-' + clip.id);
    if (!el) return;

    if (side === 'right') {
      const newDur = Math.max(0.05, origDuration + dx);
      clip.duration = Math.min(newDur, (clip.audioBuffer?.duration ?? newDur) - (clip.offset ?? 0));
      el.style.width = (clip.duration * state.pxPerSec) + 'px';
    } else {
      const newStart = Math.max(0, origStart + dx);
      const delta = newStart - origStart;
      const newDur = Math.max(0.05, origDuration - delta);
      clip.startTime = newStart;
      clip.offset = (clip.offset ?? 0) + delta;
      clip.duration = newDur;
      el.style.left = (clip.startTime * state.pxPerSec) + 'px';
      el.style.width = (clip.duration * state.pxPerSec) + 'px';
    }
    this._updateProjectDuration();
  }

  _updatePlayhead(t) {
    const ph = document.getElementById('playhead');
    if (ph) ph.style.left = (t * state.pxPerSec) + 'px';
  }

  _updateSelectionOverlay() {
    const overlay = document.getElementById('selection-overlay');
    if (!overlay) return;
    if (!state.selection) { overlay.style.display = 'none'; return; }
    overlay.style.display = 'block';
    overlay.style.left   = (state.selection.start * state.pxPerSec) + 'px';
    overlay.style.width  = ((state.selection.end - state.selection.start) * state.pxPerSec) + 'px';
  }

  _updateRuler() {
    const canvas = document.getElementById('ruler-canvas');
    const wrap = document.getElementById('ruler-wrap');
    if (!canvas || !wrap) return;
    canvas.style.width = wrap.offsetWidth + 'px';
    canvas.width = wrap.offsetWidth;
    canvas.height = wrap.offsetHeight;
    WaveformRenderer.drawRuler(canvas, state.pxPerSec, state.scrollLeft, wrap.offsetWidth, state.bpm);
  }

  _updateProjectDuration() {
    let d = 0;
    for (const t of state.tracks) {
      for (const c of t.clips) d = Math.max(d, c.startTime + c.duration);
    }
    d = Math.max(30, d + 5);
    const content = document.getElementById('tracks-content');
    if (content) content.style.minWidth = (d * state.pxPerSec) + 'px';
    const ruler = document.getElementById('ruler-canvas');
    if (ruler) ruler.style.width = (d * state.pxPerSec) + 'px';
    document.getElementById('duration-display').textContent = this._fmtTime(d);
  }

  // ── Toolbar bindings ──────────────────────────────────────────────────────

  _bindToolbar() {
    document.querySelectorAll('.tool-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tool-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.activeTool = btn.dataset.tool;
        document.getElementById('tracks-content').style.cursor =
          state.activeTool === 'razor' ? 'crosshair' : 'default';
      });
    });

    document.getElementById('add-track-btn')?.addEventListener('click', () => this.addTrack());
    document.getElementById('bpm-input')?.addEventListener('change', e => {
      state.bpm = parseInt(e.target.value) || 120;
    });
  }

  _bindTransport() {
    document.getElementById('btn-play')?.addEventListener('click', () => this.play());
    document.getElementById('btn-stop')?.addEventListener('click', () => this.stop());
    document.getElementById('btn-to-start')?.addEventListener('click', () => { this.stop(); this.seek(0); });
    document.getElementById('btn-record')?.addEventListener('click', () => this.toggleRecord());
    document.getElementById('btn-loop')?.addEventListener('click', (e) => {
      state.loopEnabled = !state.loopEnabled;
      e.currentTarget.classList.toggle('active', state.loopEnabled);
    });
  }

  _setPlayBtnState(playing) {
    const btn = document.getElementById('btn-play');
    document.getElementById('icon-play').style.display  = playing ? 'none' : '';
    document.getElementById('icon-pause').style.display = playing ? '' : 'none';
    btn?.classList.toggle('playing', playing);
  }

  _bindMasterVolume() {
    const slider = document.getElementById('master-volume');
    const label  = document.getElementById('master-vol-label');
    const fader  = document.getElementById('master-fader');
    slider?.addEventListener('input', () => {
      const v = parseInt(slider.value);
      if (label) label.textContent = v + '%';
      if (fader) fader.value = v;
      audioEngine.setMasterVolume(v / 100);
    });
    fader?.addEventListener('input', () => {
      const v = parseInt(fader.value);
      if (slider) slider.value = v;
      if (label) label.textContent = v + '%';
      audioEngine.setMasterVolume(v / 100);
    });
  }

  _bindZoom() {
    const slider = document.getElementById('zoom-slider');
    slider?.addEventListener('input', () => {
      state.pxPerSec = parseInt(slider.value);
      this._reRenderAllClips();
      this._updateRuler();
      this._updatePlayhead(state.playPosition);
    });
    document.getElementById('zoom-in-btn')?.addEventListener('click',  () => this.zoomIn());
    document.getElementById('zoom-out-btn')?.addEventListener('click', () => this.zoomOut());
  }

  _bindMenuDropdowns() {
    // Close dropdowns when clicking outside
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu-group')) {
        document.querySelectorAll('.menu-dropdown').forEach(d => d.style.display = '');
      }
    });
  }

  _bindTabs() {
    document.querySelectorAll('.panel-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.panel-tab').forEach(b => b.classList.remove('active'));
        document.querySelectorAll('.panel-page').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        const tab = btn.dataset.tab;
        document.getElementById('page-' + tab)?.classList.add('active');
        if (tab === 'eq') setTimeout(() => effectsChain._redrawEQ(), 50);
      });
    });
  }

  _bindFileImport() {
    const fileInput = document.getElementById('file-import');
    fileInput?.addEventListener('change', async () => {
      const files = [...fileInput.files];
      fileInput.value = '';
      for (const file of files) {
        showProgress('Importing ' + file.name + '...', 20);
        try {
          await audioEngine.ensureCtx();
          const buf = await audioEngine.decodeFile(file);
          updateProgress(80);
          let tid = state.selectedTrackId;
          if (!tid) { const t = this.addTrack(file.name.replace(/\.[^.]+$/, '')); tid = t.id; }
          else {
            const track = state.tracks.find(t => t.id === tid);
            if (!track) { const t = this.addTrack(file.name.replace(/\.[^.]+$/, '')); tid = t.id; }
          }
          this.addClipToTrack(tid, buf, file.name.replace(/\.[^.]+$/, ''));
          hideProgress();
          showToast('Imported: ' + file.name, 'success');
        } catch(e) {
          hideProgress();
          showToast('Failed to import ' + file.name + ': ' + e.message, 'error');
        }
      }
    });

    // Global drag-and-drop
    document.body.addEventListener('dragover', e => e.preventDefault());
    document.body.addEventListener('drop', async e => {
      e.preventDefault();
      const files = [...e.dataTransfer.files].filter(f => f.type.startsWith('audio/'));
      if (!files.length) return;
      for (const file of files) {
        try {
          await audioEngine.ensureCtx();
          const buf = await audioEngine.decodeFile(file);
          const t = this.addTrack(file.name.replace(/\.[^.]+$/, ''));
          this.addClipToTrack(t.id, buf, file.name.replace(/\.[^.]+$/, ''));
          showToast('Imported: ' + file.name, 'success');
        } catch(err) { showToast('Could not decode ' + file.name, 'error'); }
      }
    });
  }

  _bindKeyboard() {
    document.addEventListener('keydown', (e) => {
      const active = document.activeElement;
      if (active?.tagName === 'INPUT' || active?.tagName === 'TEXTAREA') return;

      switch(e.code) {
        case 'Space': e.preventDefault(); this.play(); break;
        case 'Escape': this.stop(); break;
        case 'Home': this.stop(); this.seek(0); break;
        case 'KeyR': if (!e.ctrlKey) this.toggleRecord(); break;
        case 'KeyL': state.loopEnabled = !state.loopEnabled; break;
        case 'KeyV': document.querySelector('[data-tool="select"]')?.click(); break;
        case 'KeyC': if (!e.ctrlKey) { document.querySelector('[data-tool="razor"]')?.click(); } else this.copyClip(); break;
        case 'KeyW': document.querySelector('[data-tool="fade"]')?.click(); break;
        case 'Delete': case 'Backspace': if(!e.ctrlKey) this.deleteSelected(); break;
        case 'KeyZ': if (e.ctrlKey) { e.shiftKey ? this.redo() : this.undo(); } break;
        case 'KeyY': if (e.ctrlKey) this.redo(); break;
        case 'KeyS': if (e.ctrlKey) { e.preventDefault(); this.saveProject(); } break;
        case 'KeyE': if (e.ctrlKey) { e.preventDefault(); exportManager.showDialog(); } break;
        case 'Equal': case 'NumpadAdd': if(e.ctrlKey||e.code==='Equal') { e.preventDefault(); this.zoomIn(); } break;
        case 'Minus': case 'NumpadSubtract': if(e.ctrlKey||e.code==='Minus') { e.preventDefault(); this.zoomOut(); } break;
        case 'KeyF': if(!e.ctrlKey) this.zoomFit(); break;
        case 'KeyM': if (!e.ctrlKey && state.selectedTrackId) this._setTrackMute(state.selectedTrackId, !state.tracks.find(t=>t.id===state.selectedTrackId)?.muted); break;
        case 'KeyA': if (e.ctrlKey) { e.preventDefault(); this.selectAll(); } break;
      }
    });
  }

  _bindPanelResize() {
    const handle = document.getElementById('panel-resize');
    const panel  = document.getElementById('bottom-panel');
    let dragging = false, startY = 0, startH = 0;

    handle?.addEventListener('mousedown', (e) => {
      dragging = true;
      startY = e.clientY;
      startH = panel.offsetHeight;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const newH = startH + (startY - e.clientY);
      panel.style.height = Math.max(140, Math.min(window.innerHeight * 0.7, newH)) + 'px';
    });

    window.addEventListener('mouseup', () => { dragging = false; });
  }

  // ── Misc helpers ──────────────────────────────────────────────────────────

  _onResize() {
    this._updateRuler();
    this._updatePlayhead(state.playPosition);
  }

  _updateTimeDisplay(t) {
    document.getElementById('time-display').textContent = this._fmtTime(t);
  }

  _fmtTime(secs) {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s.toFixed(3).padStart(6, '0')}`;
  }

  newProject() {
    if (!confirm('Start a new project? Unsaved changes will be lost.')) return;
    audioEngine.stop();
    state.tracks.forEach(t => { audioEngine.removeTrackNodes(t.id); effectsChain.removeChain(t.id); });
    state.tracks = [];
    state.selectedTrackId = null;
    state.playPosition = 0;
    document.getElementById('track-header-list').innerHTML = '';
    document.getElementById('tracks-content').innerHTML = '';
    document.getElementById('mixer-strips').innerHTML = `
      <div class="mixer-master">
        <div class="strip-name">MASTER</div>
        <div class="vu-meters">
          <div class="vu-col"><div class="vu-bar-wrap"><div class="vu-bar" id="vu-master-l"></div></div><span class="vu-label">L</span></div>
          <div class="vu-col"><div class="vu-bar-wrap"><div class="vu-bar" id="vu-master-r"></div></div><span class="vu-label">R</span></div>
        </div>
        <div class="fader-wrap"><input type="range" class="v-fader" id="master-fader" min="0" max="100" value="80" orient="vertical"></div>
        <div class="strip-db">0 dB</div>
      </div>`;
    this.addTrack('Vocal');
    this.addTrack('Music');
    showToast('New project created');
  }

  saveProject() {
    const data = {
      version: '1.0',
      bpm: state.bpm,
      tracks: state.tracks.map(t => ({
        id: t.id, name: t.name, color: t.color,
        volume: t.volume, pan: t.pan, muted: t.muted,
        clips: t.clips.map(c => ({
          id: c.id, startTime: c.startTime, duration: c.duration,
          offset: c.offset, label: c.label,
        }))
      }))
    };
    const json = JSON.stringify(data, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'project.prao';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Project saved (audio clips not included)', 'success');
  }

  openProject() { document.getElementById('file-project-open')?.click(); }
}

// ── Bootstrap ──────────────────────────────────────────────────────────────
const app = new App();

window.addEventListener('DOMContentLoaded', () => {
  app.init().catch(e => {
    console.error('Init error:', e);
    showToast('Initialization error: ' + e.message, 'error');
  });
});
