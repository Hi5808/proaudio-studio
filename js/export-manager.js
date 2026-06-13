'use strict';

class ExportManager {
  constructor() {
    this.modal = null;
  }

  showDialog() {
    const modal = document.getElementById('export-modal');
    if (modal) { modal.classList.add('open'); }
    const fmt = document.getElementById('exp-format');
    if (fmt) fmt.addEventListener('change', () => {
      const qRow = document.getElementById('exp-quality-row');
      if (qRow) qRow.style.display = fmt.value === 'wav' ? 'none' : 'flex';
    }, { once: false });
  }

  closeDialog() {
    document.getElementById('export-modal')?.classList.remove('open');
  }

  async doExport() {
    const format    = document.getElementById('exp-format').value;
    const quality   = parseInt(document.getElementById('exp-quality').value);
    const sampleRate= parseInt(document.getElementById('exp-samplerate').value);
    const channels  = parseInt(document.getElementById('exp-channels').value);
    const normalize = document.getElementById('exp-normalize').checked;
    const filename  = document.getElementById('exp-filename').value || 'export';
    const rangeAll  = document.querySelector('input[name="exp-range"][value="all"]').checked;

    this.closeDialog();

    const tracks = app.getTracks();
    if (!tracks.length) { showToast('No tracks to export', 'error'); return; }

    showProgress('Rendering audio...', 0);

    try {
      // Determine duration
      let duration = 0;
      if (rangeAll) {
        for (const t of tracks) {
          for (const clip of t.clips) {
            duration = Math.max(duration, clip.startTime + clip.duration);
          }
        }
      } else {
        const sel = app.getSelection();
        if (!sel) { hideProgress(); showToast('No selection to export', 'error'); return; }
        duration = sel.end - sel.start;
      }

      if (duration <= 0) { hideProgress(); showToast('Project has no audio', 'error'); return; }
      duration = Math.min(duration, 600); // cap at 10 min safety

      // Render with OfflineAudioContext
      const offCtx = new OfflineAudioContext(channels, Math.ceil(sampleRate * duration), sampleRate);
      const masterGain = offCtx.createGain();
      masterGain.gain.value = document.getElementById('master-volume')
        ? parseInt(document.getElementById('master-volume').value) / 100
        : 0.8;
      masterGain.connect(offCtx.destination);

      const selOffset = rangeAll ? 0 : (app.getSelection()?.start ?? 0);

      for (const track of tracks) {
        if (track.muted) continue;
        const trackGain = offCtx.createGain();
        trackGain.gain.value = track.volume;
        const panner = offCtx.createStereoPanner();
        panner.pan.value = track.pan;
        trackGain.connect(panner);
        panner.connect(masterGain);

        for (const clip of track.clips) {
          if (!clip.audioBuffer) continue;
          const clipStart = clip.startTime - selOffset;
          const clipEnd   = clipStart + clip.duration;
          if (clipEnd <= 0 || clipStart >= duration) continue;

          const src = offCtx.createBufferSource();
          src.buffer = clip.audioBuffer;

          src.connect(trackGain);

          let when = Math.max(0, clipStart);
          let offset = (clip.offset ?? 0) + Math.max(0, -clipStart);
          let clipDur = Math.min(clip.duration, duration - when);

          src.start(when, offset, clipDur);
        }
      }

      updateProgress(10);

      const renderedBuffer = await offCtx.startRendering();
      updateProgress(60);

      // Normalize
      if (normalize) {
        const peak = this._getPeak(renderedBuffer);
        if (peak > 0) {
          const scale = 0.98 / peak;
          for (let c = 0; c < renderedBuffer.numberOfChannels; c++) {
            const data = renderedBuffer.getChannelData(c);
            for (let i = 0; i < data.length; i++) data[i] *= scale;
          }
        }
      }

      updateProgress(75);

      let blob;
      let ext;

      if (format === 'wav') {
        blob = this._encodeWAV(renderedBuffer, channels);
        ext = 'wav';
      } else if (format === 'mp3') {
        if (!window.lamejsLoaded) {
          hideProgress();
          showToast('MP3 encoder not available (CDN blocked?), exporting as WAV', 'error');
          blob = this._encodeWAV(renderedBuffer, channels);
          ext = 'wav';
        } else {
          blob = this._encodeMP3(renderedBuffer, quality, channels);
          ext = 'mp3';
        }
      } else if (format === 'ogg') {
        // Fallback to WAV if OGG MediaRecorder not available
        blob = this._encodeWAV(renderedBuffer, channels);
        ext = 'wav';
        showToast('OGG not supported in this browser, exported as WAV', 'error');
      }

      updateProgress(95);

      // Trigger download
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${filename}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);

      hideProgress();
      showToast(`Exported ${filename}.${ext} (${(blob.size / 1024 / 1024).toFixed(1)} MB)`, 'success');

    } catch(e) {
      hideProgress();
      showToast('Export failed: ' + e.message, 'error');
      console.error(e);
    }
  }

  _getPeak(audioBuffer) {
    let peak = 0;
    for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
      const data = audioBuffer.getChannelData(c);
      for (let i = 0; i < data.length; i++) {
        const abs = Math.abs(data[i]);
        if (abs > peak) peak = abs;
      }
    }
    return peak;
  }

  _encodeWAV(audioBuffer, numChannels) {
    const sampleRate = audioBuffer.sampleRate;
    const numSamples = audioBuffer.length;
    const ch = Math.min(numChannels, audioBuffer.numberOfChannels);
    const bytesPerSample = 2; // 16-bit
    const blockAlign = ch * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = numSamples * blockAlign;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, ch, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    // Interleave channels
    const channels = [];
    for (let c = 0; c < ch; c++) channels.push(audioBuffer.getChannelData(c));

    let offset = 44;
    for (let i = 0; i < numSamples; i++) {
      for (let c = 0; c < ch; c++) {
        const s = Math.max(-1, Math.min(1, channels[c][i]));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
      }
    }

    return new Blob([buffer], { type: 'audio/wav' });
  }

  _encodeMP3(audioBuffer, kbps, numChannels) {
    const ch = Math.min(numChannels, audioBuffer.numberOfChannels);
    const sampleRate = audioBuffer.sampleRate;
    const mp3enc = new lamejs.Mp3Encoder(ch, sampleRate, kbps);

    const BLOCK = 1152;
    const left  = audioBuffer.getChannelData(0);
    const right = ch > 1 ? audioBuffer.getChannelData(1) : left;
    const chunks = [];

    const toInt16 = (f32) => {
      const i16 = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        i16[i] = Math.max(-32768, Math.min(32767, Math.round(f32[i] * 32767)));
      }
      return i16;
    };

    for (let pos = 0; pos < audioBuffer.length; pos += BLOCK) {
      const lBlock = left.slice(pos, pos + BLOCK);
      const rBlock = right.slice(pos, pos + BLOCK);
      const lInt = toInt16(lBlock);
      const rInt = toInt16(rBlock);
      const buf = ch > 1 ? mp3enc.encodeBuffer(lInt, rInt) : mp3enc.encodeBuffer(lInt);
      if (buf.length > 0) chunks.push(buf);
    }

    const end = mp3enc.flush();
    if (end.length > 0) chunks.push(end);

    return new Blob(chunks, { type: 'audio/mp3' });
  }
}

// ── Progress helpers ──────────────────────────────────────────────────────

function showProgress(title, pct) {
  document.getElementById('progress-title').textContent = title;
  document.getElementById('modal-progress').style.width = pct + '%';
  document.getElementById('progress-modal').classList.add('open');
}

function updateProgress(pct, msg) {
  document.getElementById('modal-progress').style.width = pct + '%';
  if (msg) document.getElementById('progress-msg').textContent = msg;
}

function hideProgress() {
  document.getElementById('progress-modal')?.classList.remove('open');
}

function showToast(msg, type = '') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'toast show' + (type ? ' ' + type : '');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.className = 'toast'; }, 3500);
}

const exportManager = new ExportManager();
