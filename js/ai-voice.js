'use strict';

class AIVoice {
  constructor() {
    this.provider = localStorage.getItem('ai_provider') ?? 'elevenlabs';
    this.voices   = [];
    this.cloneFiles = [];
    this.trainerPhrases = [
      "The quick brown fox jumps over the lazy dog.",
      "She sells seashells by the seashore.",
      "How much wood would a woodchuck chuck if a woodchuck could chuck wood?",
      "Peter Piper picked a peck of pickled peppers.",
      "I have a dream that one day this nation will rise up.",
      "To be or not to be, that is the question.",
      "All that glitters is not gold, often have you heard that told.",
      "In the beginning, there was light, and light was good.",
      "The sun also rises, and the sun also sets.",
      "Elementary, my dear Watson. The game is afoot.",
      "I am the captain of my soul, the master of my fate.",
      "Ask not what your country can do for you.",
      "We choose to go to the Moon in this decade.",
      "Float like a butterfly, sting like a bee.",
      "The only thing we have to fear is fear itself.",
    ];
    this.currentPhraseIdx  = -1;
    this.trainerSamples    = [];
    this.trainerRecording  = false;
    this.trainerLastBuffer = null;
    this.setupGuideOpen    = false;
  }

  // ── Provider switching ────────────────────────────────────────────────────

  switchProvider(provider) {
    this.provider = provider;
    localStorage.setItem('ai_provider', provider);

    // Config panels
    document.querySelectorAll('.prov-config').forEach(el => el.classList.remove('active'));
    document.getElementById('prov-config-' + provider)?.classList.add('active');

    // Provider buttons
    document.querySelectorAll('.provider-btn').forEach(btn =>
      btn.classList.toggle('active', btn.dataset.provider === provider));

    // Show/hide ElevenLabs-specific voice params
    const isEL = provider === 'elevenlabs';
    const isFish = provider === 'fish';
    const isLocal = provider === 'local';

    document.getElementById('el-voice-params').style.display = isEL ? 'flex' : 'none';
    document.getElementById('model-field').style.display     = isEL ? '' : 'none';
    document.getElementById('language-field').style.display  = isLocal ? '' : 'none';

    // Clone panel: hide upload form for local (just drop files in folder)
    document.getElementById('clone-form-main').style.display  = isLocal ? 'none' : '';
    document.getElementById('local-clone-info').style.display = isLocal ? '' : 'none';

    // Reset voice list
    const sel = document.getElementById('ai-voice-select');
    if (sel) sel.innerHTML = '<option value="">— load voices first —</option>';
    this.voices = [];

    this._setTTSStatus('', '');
  }

  // ── API Keys ──────────────────────────────────────────────────────────────

  saveKey(provider) {
    const idMap = { elevenlabs: 'el-api-key', fish: 'fish-api-key' };
    const storeMap = { elevenlabs: 'el_api_key', fish: 'fish_api_key' };
    const el = document.getElementById(idMap[provider]);
    if (!el?.value.trim()) { showToast('Enter a key first', 'error'); return; }
    localStorage.setItem(storeMap[provider], el.value.trim());
    showToast('API key saved', 'success');
  }

  _getKey(provider) {
    const storeMap = { elevenlabs: 'el_api_key', fish: 'fish_api_key' };
    return localStorage.getItem(storeMap[provider] ?? '') ?? '';
  }

  _loadSavedKeys() {
    const elKey   = localStorage.getItem('el_api_key');
    const fishKey = localStorage.getItem('fish_api_key');
    if (elKey)   { const el = document.getElementById('el-api-key');   if (el) el.value = elKey; }
    if (fishKey) { const el = document.getElementById('fish-api-key'); if (el) el.value = fishKey; }
    const localUrl = localStorage.getItem('local_tts_url');
    if (localUrl) { const el = document.getElementById('local-url'); if (el) el.value = localUrl; }
  }

  // ── Load Voices ───────────────────────────────────────────────────────────

  async loadVoices() {
    const p = this.provider;
    if (p === 'elevenlabs') await this._loadVoicesElevenLabs();
    else if (p === 'fish')  await this._loadVoicesFish();
    else if (p === 'local') await this._loadVoicesLocal();
  }

  async _loadVoicesElevenLabs() {
    const key = this._getKey('elevenlabs');
    if (!key) { showToast('Enter ElevenLabs API key first', 'error'); return; }
    this._setTTSStatus('Loading voices...', '');
    try {
      const resp = await fetch('https://api.elevenlabs.io/v1/voices', {
        headers: { 'xi-api-key': key }
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      this.voices = data.voices ?? [];
      this._populateVoiceSelect(
        this.voices.map(v => ({ id: v.voice_id, name: v.name + (v.labels?.accent ? ' · ' + v.labels.accent : '') }))
      );
      this._setTTSStatus(`${this.voices.length} voices loaded`, 'success');
    } catch(e) { this._setTTSStatus('Failed: ' + e.message, 'error'); }
  }

  async _loadVoicesFish() {
    const key = this._getKey('fish');
    if (!key) { showToast('Enter Fish Audio API key first', 'error'); return; }
    this._setTTSStatus('Loading voices...', '');
    try {
      const resp = await fetch('https://api.fish.audio/v1/models?pageSize=30&type=tts', {
        headers: { 'Authorization': `Bearer ${key}` }
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      const items = data.items ?? data.models ?? [];
      this.voices = items;
      this._populateVoiceSelect(
        items.map(v => ({ id: v._id ?? v.id, name: v.title ?? v.name ?? v._id }))
      );
      this._setTTSStatus(`${items.length} voices loaded`, 'success');
    } catch(e) { this._setTTSStatus('Failed: ' + e.message, 'error'); }
  }

  async _loadVoicesLocal() {
    const url = document.getElementById('local-url')?.value?.trim() || 'http://localhost:7860';
    localStorage.setItem('local_tts_url', url);
    this._setTTSStatus('Connecting to local server...', '');
    try {
      const resp = await fetch(url + '/speakers');
      if (!resp.ok) throw new Error('Server returned ' + resp.status);
      const data = await resp.json();
      const speakers = data.speakers ?? [];
      if (!speakers.length) {
        this._setTTSStatus('No speakers found. Add .wav files to local-server/samples/', 'error');
        return;
      }
      this._populateVoiceSelect(speakers.map(s => ({ id: s.id ?? s.name, name: s.name ?? s.id })));
      this._setTTSStatus(`${speakers.length} speakers loaded`, 'success');
    } catch(e) {
      this._setTTSStatus('Cannot reach server — is it running?', 'error');
    }
  }

  _populateVoiceSelect(voices) {
    const sel = document.getElementById('ai-voice-select');
    if (!sel) return;
    sel.innerHTML = '';
    for (const v of voices) {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = v.name;
      sel.appendChild(opt);
    }
  }

  // ── Local connection test ─────────────────────────────────────────────────

  async testLocalConnection() {
    const url = document.getElementById('local-url')?.value?.trim() || 'http://localhost:7860';
    this._setTTSStatus('Testing connection...', '');
    try {
      const resp = await fetch(url + '/health', { signal: AbortSignal.timeout(5000) });
      if (!resp.ok) throw new Error('status ' + resp.status);
      const data = await resp.json();
      this._setTTSStatus(`Connected ✓  model: ${data.model ?? 'xtts_v2'}`, 'success');
    } catch(e) {
      this._setTTSStatus('Not reachable — start the server first', 'error');
    }
  }

  toggleSetupGuide() {
    const guide = document.getElementById('local-setup-guide');
    if (!guide) return;
    this.setupGuideOpen = !this.setupGuideOpen;
    guide.style.display = this.setupGuideOpen ? 'block' : 'none';
  }

  // ── Generate Speech ───────────────────────────────────────────────────────

  async generateSpeech(addToTrack = false) {
    const p = this.provider;
    if (p === 'elevenlabs') await this._generateElevenLabs(addToTrack);
    else if (p === 'fish')  await this._generateFish(addToTrack);
    else if (p === 'local') await this._generateLocal(addToTrack);
  }

  async _generateElevenLabs(addToTrack) {
    const key     = this._getKey('elevenlabs');
    const text    = document.getElementById('tts-text')?.value?.trim();
    const voiceId = document.getElementById('ai-voice-select')?.value;
    const model   = document.getElementById('el-model')?.value ?? 'eleven_multilingual_v2';
    const stab    = (parseInt(document.getElementById('el-stability')?.value  ?? 50)) / 100;
    const sim     = (parseInt(document.getElementById('el-similarity')?.value ?? 75)) / 100;
    const style   = (parseInt(document.getElementById('el-style')?.value      ?? 0))  / 100;

    if (!key)     { showToast('Enter ElevenLabs API key', 'error'); return; }
    if (!text)    { showToast('Enter some text', 'error'); return; }
    if (!voiceId) { showToast('Select a voice', 'error'); return; }

    this._setTTSStatus('Generating...', '');
    showProgress('Generating speech (ElevenLabs)...', 20);
    try {
      const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
        method: 'POST',
        headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
        body: JSON.stringify({
          text,
          model_id: model,
          voice_settings: { stability: stab, similarity_boost: sim, style, use_speaker_boost: true }
        })
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      updateProgress(70);
      await this._handleAudioResponse(resp, addToTrack, text);
    } catch(e) {
      hideProgress();
      this._setTTSStatus('Error: ' + e.message, 'error');
    }
  }

  async _generateFish(addToTrack) {
    const key     = this._getKey('fish');
    const text    = document.getElementById('tts-text')?.value?.trim();
    const voiceId = document.getElementById('ai-voice-select')?.value;

    if (!key)     { showToast('Enter Fish Audio API key', 'error'); return; }
    if (!text)    { showToast('Enter some text', 'error'); return; }
    if (!voiceId) { showToast('Select a voice', 'error'); return; }

    this._setTTSStatus('Generating...', '');
    showProgress('Generating speech (Fish Audio)...', 20);
    try {
      const resp = await fetch('https://api.fish.audio/v1/tts', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          reference_id: voiceId,
          format: 'mp3',
          normalize: true,
          latency: 'normal',
        })
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      updateProgress(70);
      await this._handleAudioResponse(resp, addToTrack, text);
    } catch(e) {
      hideProgress();
      this._setTTSStatus('Error: ' + e.message, 'error');
    }
  }

  async _generateLocal(addToTrack) {
    const url      = document.getElementById('local-url')?.value?.trim() || 'http://localhost:7860';
    const text     = document.getElementById('tts-text')?.value?.trim();
    const speakerId= document.getElementById('ai-voice-select')?.value;
    const language = document.getElementById('local-language')?.value ?? 'en';

    if (!text) { showToast('Enter some text', 'error'); return; }

    this._setTTSStatus('Generating (local)...', '');
    showProgress('Generating speech (Local XTTS)...', 20);
    try {
      const resp = await fetch(url + '/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, speaker_wav: speakerId || null, language })
      });
      if (!resp.ok) throw new Error(`Server error ${resp.status}: ${await resp.text()}`);
      updateProgress(70);
      await this._handleAudioResponse(resp, addToTrack, text);
    } catch(e) {
      hideProgress();
      this._setTTSStatus('Error: ' + e.message + ' (is the server running?)', 'error');
    }
  }

  async _handleAudioResponse(resp, addToTrack, text) {
    const ab = await resp.arrayBuffer();
    const audioBuffer = await audioEngine.decodeArrayBuffer(ab.slice(0));
    updateProgress(90);

    if (addToTrack) {
      const tid = app.getSelectedTrackId();
      if (!tid) { hideProgress(); showToast('Select a track first', 'error'); return; }
      app.addClipToTrack(tid, audioBuffer, 'AI: ' + text.substring(0, 30));
      hideProgress();
      this._setTTSStatus('Added to track!', 'success');
      showToast('AI speech added to track', 'success');
    } else {
      await audioEngine.ensureCtx();
      const src = audioEngine.ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(audioEngine.masterGain);
      src.start();
      hideProgress();
      this._setTTSStatus('Playing preview... click "Add to Track" to use it.', 'success');
      src.onended = () => this._setTTSStatus('Done.', 'success');
    }
  }

  // ── Voice Cloning ─────────────────────────────────────────────────────────

  async cloneVoice() {
    if (this.provider === 'local') {
      showToast('For Local XTTS, just drop a .wav file in local-server/samples/', 'error'); return;
    }
    if (this.provider === 'elevenlabs') await this._cloneElevenLabs();
    else if (this.provider === 'fish')  await this._cloneFish();
  }

  async _cloneElevenLabs() {
    const key  = this._getKey('elevenlabs');
    const name = document.getElementById('clone-name')?.value?.trim();
    const desc = document.getElementById('clone-desc')?.value?.trim();
    if (!key)  { showToast('Enter ElevenLabs API key', 'error'); return; }
    if (!name) { showToast('Enter a voice name', 'error'); return; }
    if (!this.cloneFiles.length) { showToast('Add at least 1 audio sample', 'error'); return; }

    this._setCloneStatus('Uploading samples...', '');
    showProgress('Cloning voice (ElevenLabs)...', 10);
    try {
      const form = new FormData();
      form.append('name', name);
      if (desc) form.append('description', desc);
      for (const f of this.cloneFiles) form.append('files', f);

      const resp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
        method: 'POST',
        headers: { 'xi-api-key': key },
        body: form,
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      updateProgress(90);
      await this._loadVoicesElevenLabs();
      hideProgress();
      this.cloneFiles = [];
      this._renderCloneFileList();
      this._setCloneStatus(`Voice "${name}" created (ID: ${data.voice_id})`, 'success');
      showToast('Voice cloned!', 'success');
    } catch(e) { hideProgress(); this._setCloneStatus('Error: ' + e.message, 'error'); }
  }

  async _cloneFish() {
    const key  = this._getKey('fish');
    const name = document.getElementById('clone-name')?.value?.trim();
    if (!key)  { showToast('Enter Fish Audio API key', 'error'); return; }
    if (!name) { showToast('Enter a voice name', 'error'); return; }
    if (!this.cloneFiles.length) { showToast('Add at least 1 audio sample', 'error'); return; }

    this._setCloneStatus('Uploading...', '');
    showProgress('Cloning voice (Fish Audio)...', 10);
    try {
      const form = new FormData();
      form.append('title', name);
      form.append('type', 'tts');
      form.append('train_mode', 'fast');
      for (const f of this.cloneFiles) form.append('voices', f);

      const resp = await fetch('https://api.fish.audio/v1/models', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${key}` },
        body: form,
      });
      if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
      const data = await resp.json();
      updateProgress(90);
      await this._loadVoicesFish();
      hideProgress();
      this.cloneFiles = [];
      this._renderCloneFileList();
      this._setCloneStatus(`Voice "${name}" created`, 'success');
      showToast('Voice cloned!', 'success');
    } catch(e) { hideProgress(); this._setCloneStatus('Error: ' + e.message, 'error'); }
  }

  // Clone file list management
  initCloneUI() {
    const dropZone  = document.getElementById('clone-drop-zone');
    const fileInput = document.getElementById('clone-files');
    if (!dropZone || !fileInput) return;
    dropZone.addEventListener('dragover',  e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', e => {
      e.preventDefault(); dropZone.classList.remove('drag-over');
      this._addCloneFiles([...e.dataTransfer.files]);
    });
    fileInput.addEventListener('change', () => { this._addCloneFiles([...fileInput.files]); fileInput.value = ''; });
  }

  _addCloneFiles(files) {
    for (const f of files) {
      if (f.type.startsWith('audio/') && !this.cloneFiles.find(x => x.name === f.name))
        this.cloneFiles.push(f);
    }
    this._renderCloneFileList();
  }

  _renderCloneFileList() {
    const list = document.getElementById('clone-file-list');
    if (!list) return;
    list.innerHTML = '';
    this.cloneFiles.forEach((f, i) => {
      const div = document.createElement('div');
      div.className = 'file-item';
      div.innerHTML = `<span>🎵 ${f.name} (${(f.size/1024).toFixed(0)} KB)</span>
        <button onclick="aiVoice.removeCloneFile(${i})" style="background:none;border:none;color:#e94560;cursor:pointer">✕</button>`;
      list.appendChild(div);
    });
  }

  removeCloneFile(idx) { this.cloneFiles.splice(idx, 1); this._renderCloneFileList(); }

  // ── Voice Trainer ─────────────────────────────────────────────────────────

  nextPhrase() {
    this.currentPhraseIdx = (this.currentPhraseIdx + 1) % this.trainerPhrases.length;
    const el = document.getElementById('trainer-phrase');
    if (el) el.textContent = this.trainerPhrases[this.currentPhraseIdx];
  }

  async toggleTrainerRecord() {
    const btn    = document.getElementById('trainer-rec-btn');
    const canvas = document.getElementById('trainer-wave-canvas');
    if (!canvas) return;
    canvas.width  = canvas.offsetWidth;
    canvas.height = canvas.offsetHeight;

    if (!this.trainerRecording) {
      this.trainerRecording = true;
      if (btn) { btn.textContent = '⏹ Stop'; btn.classList.add('recording'); }
      try {
        await audioEngine.startTrainerRecording(canvas);
      } catch(e) {
        showToast('Mic access denied: ' + e.message, 'error');
        this.trainerRecording = false;
        if (btn) { btn.textContent = '⏺ Record'; btn.classList.remove('recording'); }
      }
    } else {
      this.trainerRecording = false;
      if (btn) { btn.textContent = '⏺ Record'; btn.classList.remove('recording'); }
      try {
        this.trainerLastBuffer = await audioEngine.stopTrainerRecording();
        this._drawTrainerStatic(canvas, this.trainerLastBuffer);
        showToast('Recorded. Preview or save.', 'success');
      } catch(e) { showToast('Recording failed: ' + e.message, 'error'); }
    }
  }

  async playTrainerBack() {
    if (!this.trainerLastBuffer) { showToast('Nothing recorded yet', 'error'); return; }
    await audioEngine.ensureCtx();
    const src = audioEngine.ctx.createBufferSource();
    src.buffer = this.trainerLastBuffer;
    src.connect(audioEngine.masterGain);
    src.start();
  }

  savePhraseSample() {
    if (!this.trainerLastBuffer) { showToast('Record a sample first', 'error'); return; }
    this.trainerSamples.push({ buffer: this.trainerLastBuffer, phrase: this.trainerPhrases[this.currentPhraseIdx] ?? '' });
    this.trainerLastBuffer = null;
    const count = this.trainerSamples.length;
    const countEl   = document.getElementById('trainer-count');
    const progFill  = document.getElementById('trainer-prog-fill');
    const submitBtn = document.getElementById('trainer-submit-btn');
    if (countEl)   countEl.textContent = count;
    if (progFill)  progFill.style.width = (count / this.trainerPhrases.length * 100) + '%';
    if (submitBtn) submitBtn.disabled = count < 5;
    showToast(`Sample ${count} saved!`, 'success');
    this.nextPhrase();
  }

  async submitTrainerSamples() {
    const p = this.provider;
    if (p === 'local') { showToast('Drop samples directly in local-server/samples/ folder', 'error'); return; }
    if (this.trainerSamples.length < 5) { showToast('Record at least 5 samples', 'error'); return; }
    const key = this._getKey(p);
    if (!key) { showToast('Enter API key first', 'error'); return; }

    showProgress('Encoding samples...', 10);
    try {
      const audioFiles = [];
      for (let i = 0; i < this.trainerSamples.length; i++) {
        const wav = exportManager._encodeWAV(this.trainerSamples[i].buffer, 1);
        audioFiles.push(new File([wav], `sample_${i}.wav`, { type: 'audio/wav' }));
        updateProgress(10 + (i / this.trainerSamples.length) * 50);
      }

      const name = `Trainer Voice ${new Date().toLocaleDateString()}`;
      const form = new FormData();

      if (p === 'elevenlabs') {
        form.append('name', name);
        for (const f of audioFiles) form.append('files', f);
        const resp = await fetch('https://api.elevenlabs.io/v1/voices/add', {
          method: 'POST', headers: { 'xi-api-key': key }, body: form
        });
        if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
        await this._loadVoicesElevenLabs();

      } else if (p === 'fish') {
        form.append('title', name);
        form.append('type', 'tts');
        form.append('train_mode', 'fast');
        for (const f of audioFiles) form.append('voices', f);
        const resp = await fetch('https://api.fish.audio/v1/models', {
          method: 'POST', headers: { 'Authorization': `Bearer ${key}` }, body: form
        });
        if (!resp.ok) throw new Error(`${resp.status}: ${await resp.text()}`);
        await this._loadVoicesFish();
      }

      hideProgress();
      showToast('Voice submitted for training!', 'success');
    } catch(e) { hideProgress(); showToast('Submission failed: ' + e.message, 'error'); }
  }

  _drawTrainerStatic(canvas, buf) {
    if (!buf) return;
    const peaks = WaveformRenderer.computePeaks(buf, canvas.width);
    WaveformRenderer.drawWaveform(canvas, peaks, '#e94560', '#0d0d14');
  }

  // ── Status helpers ────────────────────────────────────────────────────────

  _setTTSStatus(msg, type) {
    const el = document.getElementById('tts-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'status-msg' + (type ? ' ' + type : '');
  }

  _setCloneStatus(msg, type) {
    const el = document.getElementById('clone-status');
    if (!el) return;
    el.textContent = msg;
    el.className = 'status-msg' + (type ? ' ' + type : '');
  }

  // ── Bind UI ───────────────────────────────────────────────────────────────

  bindUI() {
    this._loadSavedKeys();
    this.initCloneUI();

    // Provider buttons
    document.querySelectorAll('.provider-btn').forEach(btn => {
      btn.addEventListener('click', () => this.switchProvider(btn.dataset.provider));
    });

    // AI sub-tabs
    document.querySelectorAll('.ai-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.ai-tab').forEach(b => b.classList.remove('active'));
        document.querySelectorAll('.ai-page').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('aitab-' + btn.dataset.aitab)?.classList.add('active');
      });
    });

    // EL voice params live labels
    const bindRange = (id, labelId) => {
      const el = document.getElementById(id), lbl = document.getElementById(labelId);
      if (el && lbl) el.addEventListener('input', () => { lbl.textContent = el.value; });
    };
    bindRange('el-stability',  'el-stab-v');
    bindRange('el-similarity', 'el-sim-v');
    bindRange('el-style',      'el-style-v');

    // Restore last provider
    this.switchProvider(this.provider);
  }
}

const aiVoice = new AIVoice();
