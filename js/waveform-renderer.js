'use strict';

class WaveformRenderer {
  // Compute peak data (min/max per pixel column) from an AudioBuffer
  static computePeaks(audioBuffer, pixelWidth) {
    const numChannels = audioBuffer.numberOfChannels;
    const numSamples = audioBuffer.length;
    const samplesPerPixel = Math.max(1, Math.floor(numSamples / pixelWidth));
    const peaks = { min: new Float32Array(pixelWidth), max: new Float32Array(pixelWidth) };

    for (let px = 0; px < pixelWidth; px++) {
      let min = 0, max = 0;
      const start = px * samplesPerPixel;
      const end = Math.min(start + samplesPerPixel, numSamples);

      for (let c = 0; c < numChannels; c++) {
        const data = audioBuffer.getChannelData(c);
        for (let i = start; i < end; i++) {
          const v = data[i];
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
      peaks.min[px] = min;
      peaks.max[px] = max;
    }
    return peaks;
  }

  // Draw a waveform onto a canvas element
  static drawWaveform(canvas, peaks, color, bgColor) {
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const mid = H / 2;

    ctx.clearRect(0, 0, W, H);

    // Background
    if (bgColor) {
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, W, H);
    }

    if (!peaks || peaks.min.length === 0) return;

    const len = peaks.min.length;
    const scaleX = W / len;

    // Waveform fill (mirror: top positive, bottom negative)
    ctx.fillStyle = color ?? '#4ecdc4';

    for (let i = 0; i < len; i++) {
      const x = Math.floor(i * scaleX);
      const w = Math.max(1, Math.ceil(scaleX));
      const yTop = (1 - peaks.max[i]) * mid;
      const yBot = (1 - peaks.min[i]) * mid;
      ctx.fillRect(x, yTop, w, Math.max(1, yBot - yTop));
    }

    // Center line
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(W, mid);
    ctx.stroke();
  }

  // Draw ruler tick marks
  static drawRuler(canvas, pxPerSec, scrollLeft, width, bpm) {
    const ctx = canvas.getContext('2d');
    const H = canvas.height;
    const W = width;

    // DPI scaling
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      ctx.scale(dpr, dpr);
    }

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#13131e';
    ctx.fillRect(0, 0, W, H);

    // Bottom border line
    ctx.strokeStyle = '#2e2e50';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, H - 0.5);
    ctx.lineTo(W, H - 0.5);
    ctx.stroke();

    // Determine tick interval based on zoom
    const intervals = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300];
    const minPxPerTick = 50;
    let interval = intervals.find(iv => iv * pxPerSec >= minPxPerTick) ?? 300;

    const startTime = scrollLeft / pxPerSec;
    const endTime = (scrollLeft + W) / pxPerSec;

    ctx.font = '9px Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';

    for (let t = Math.floor(startTime / interval) * interval; t <= endTime + interval; t += interval) {
      const x = t * pxPerSec - scrollLeft;
      if (x < -10 || x > W + 10) continue;

      const isMajor = Math.abs(t % (interval * 5)) < interval * 0.001;

      ctx.strokeStyle = isMajor ? '#3a3a60' : '#2a2a48';
      ctx.lineWidth = isMajor ? 1 : 0.5;
      ctx.beginPath();
      ctx.moveTo(x, isMajor ? 0 : H / 2);
      ctx.lineTo(x, H - 1);
      ctx.stroke();

      if (isMajor || interval >= 1) {
        ctx.fillStyle = '#60608a';
        ctx.fillText(WaveformRenderer.formatTime(t), x, H - 2);
      }
    }
  }

  static formatTime(seconds) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (s === Math.floor(s)) {
      return `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
    }
    return `${m}:${s.toFixed(1).padStart(4, '0')}`;
  }

  // Draw the spectrum analyzer bar chart
  static drawSpectrum(canvas, specData, barColor1, barColor2) {
    if (!specData) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;

    ctx.fillStyle = '#0d0d14';
    ctx.fillRect(0, 0, W, H);

    const { freqL, freqR, size } = specData;
    const barW = Math.max(2, W / size * 2);
    const grad = ctx.createLinearGradient(0, H, 0, 0);
    grad.addColorStop(0, '#4ecdc4');
    grad.addColorStop(0.6, '#ffe66d');
    grad.addColorStop(1.0, '#e94560');
    ctx.fillStyle = grad;

    for (let i = 0; i < size; i++) {
      const avg = (freqL[i] + freqR[i]) / 2;
      const barH = (avg / 255) * H;
      const x = (i / size) * W;
      ctx.fillRect(x, H - barH, barW * 0.85, barH);
    }

    // Frequency grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.04)';
    ctx.lineWidth = 1;
    for (let db = 0; db <= H; db += H / 6) {
      ctx.beginPath();
      ctx.moveTo(0, db);
      ctx.lineTo(W, db);
      ctx.stroke();
    }
  }

  // Draw EQ frequency response curve
  static drawEQ(canvas, filterNodes, ctx_audio) {
    if (!canvas || !filterNodes || !filterNodes.length) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;

    ctx.fillStyle = '#0d0d14';
    ctx.fillRect(0, 0, W, H);

    // Grid
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    [0.25, 0.5, 0.75].forEach(frac => {
      ctx.beginPath(); ctx.moveTo(0, frac * H); ctx.lineTo(W, frac * H); ctx.stroke();
    });
    [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9].forEach(frac => {
      ctx.beginPath(); ctx.moveTo(frac * W, 0); ctx.lineTo(frac * W, H); ctx.stroke();
    });

    // 0 dB line
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, H / 2);
    ctx.lineTo(W, H / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // Build frequency array (log scale 20Hz → 20kHz)
    const numPoints = W;
    const freqArray = new Float32Array(numPoints);
    for (let i = 0; i < numPoints; i++) {
      freqArray[i] = 20 * Math.pow(1000, i / (numPoints - 1));
    }

    // Compute combined magnitude response
    const totalMag = new Float32Array(numPoints).fill(1);
    const tmpMag = new Float32Array(numPoints);
    const tmpPhase = new Float32Array(numPoints);

    for (const filter of filterNodes) {
      if (!filter || filter.type === 'bypass') continue;
      try {
        filter.getFrequencyResponse(freqArray, tmpMag, tmpPhase);
        for (let i = 0; i < numPoints; i++) totalMag[i] *= tmpMag[i];
      } catch(_) {}
    }

    // Draw curve (dB: 20 * log10(mag))
    const dBRange = 24; // ±24 dB display range
    ctx.strokeStyle = '#4a9eff';
    ctx.lineWidth = 2;
    ctx.shadowBlur = 6;
    ctx.shadowColor = '#4a9eff';
    ctx.beginPath();
    for (let i = 0; i < numPoints; i++) {
      const db = 20 * Math.log10(Math.max(1e-6, totalMag[i]));
      const y = H / 2 - (db / dBRange) * (H / 2);
      i === 0 ? ctx.moveTo(i, y) : ctx.lineTo(i, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Fill under curve
    ctx.strokeStyle = 'transparent';
    ctx.fillStyle = 'rgba(74,158,255,0.08)';
    ctx.lineTo(numPoints - 1, H / 2);
    ctx.lineTo(0, H / 2);
    ctx.closePath();
    ctx.fill();
  }
}

window.WaveformRenderer = WaveformRenderer;
