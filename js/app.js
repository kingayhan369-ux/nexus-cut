/* ==========================================================
   Nexus Cut — منطق رابط کاربری

   قرارداد با js/ffmpeg-worker.js:
     NexusFFmpeg.run({ file, start, end, duration, rotate, flipH, flipV,
                       crop, onStatus, onProgress }) => { blob, ext }
     NexusFFmpeg.cancel()
   ========================================================== */
(() => {
  'use strict';

  const MIN_GAP = 0.2;                        // کمترین طول برش (ثانیه)
  const MAX_SIZE = 1.5 * 1024 * 1024 * 1024;  // محدودیت حافظه‌ی ffmpeg.wasm
  const THUMB_COUNT = 8;

  const ui = Object.fromEntries([
    'fileInput', 'dropzone', 'editor', 'fileInfo', 'fileName', 'fileMeta',
    'changeFileBtn', 'stage', 'frame', 'video', 'cropBox', 'playBtn', 'playIcon',
    'currentTime', 'totalTime', 'timeline', 'thumbs', 'startHandle', 'endHandle',
    'startTime', 'endTime', 'selectedTime', 'resetBtn', 'exportBtn', 'downloadBtn',
    'statusText', 'progressText', 'progressBar', 'overlay', 'overlayText',
    'cancelBtn', 'errorToast', 'errorText', 'closeErrorBtn'
  ].map((id) => [id, document.getElementById(id)]));

  const rotateButtons = document.querySelectorAll('[data-rotate]');
  const flipButtons = document.querySelectorAll('[data-flip]');
  const cropButtons = document.querySelectorAll('[data-crop]');

  const state = {
    file: null, url: null, output: null, outputUrl: null,
    duration: 0, start: 0, end: 0,
    rotate: 0, flipH: false, flipV: false, crop: 'none',
    busy: false, cancelled: false, token: 0
  };
  let frameRequest = 0;

  /* ---------- ابزارهای کمکی ---------- */
  const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
  const even = (n) => Math.floor(n / 2) * 2;
  const isNative = () => Boolean(window.Capacitor?.isNativePlatform?.());

  function formatTime(seconds) {
    const tenths = Math.max(0, Math.round(seconds * 10));
    const total = Math.floor(tenths / 10);
    const pad = (n) => String(n).padStart(2, '0');
    const hours = Math.floor(total / 3600);
    const base = `${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}.${tenths % 10}`;
    return hours ? `${hours}:${base}` : base;
  }

  const formatSize = (bytes) =>
    `${(bytes / 1048576).toLocaleString('fa-IR', { maximumFractionDigits: 1 })} مگابایت`;

  function setStatus(text) {
    ui.statusText.textContent = text;
    if (state.busy) ui.overlayText.textContent = text;
  }

  function setProgress(ratio) {
    const value = Math.round(clamp(ratio || 0, 0, 1) * 100);
    ui.progressBar.value = value;
    ui.progressText.textContent = value ? `${value}%` : '';
  }

  function showError(message) {
    ui.errorText.textContent = message;
    ui.errorToast.hidden = false;
    ui.statusText.textContent = 'خطا رخ داد';
  }

  const hideError = () => { ui.errorToast.hidden = true; };

  function setBusy(busy, cancellable = true) {
    state.busy = busy;
    ui.overlay.hidden = !busy;
    ui.exportBtn.disabled = busy;
    ui.cancelBtn.hidden = !cancellable;
    if (busy && cancellable) ui.cancelBtn.focus();
  }

  // با هر تغییر، خروجی قبلی دیگر معتبر نیست
  function clearOutput() {
    if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
    state.outputUrl = null;
    state.output = null;
    ui.downloadBtn.hidden = true;
    ui.downloadBtn.removeAttribute('href');
    setProgress(0);
  }

  /* ---------- بارگذاری ویدیو ---------- */
  function loadFile(file) {
    if (!file || state.busy) return;
    const looksLikeVideo = file.type.startsWith('video/') ||
      /\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i.test(file.name);
    if (!looksLikeVideo) return showError('لطفاً یک فایل ویدیویی انتخاب کنید.');
    if (file.size > MAX_SIZE) return showError('حجم ویدیو باید کمتر از ۱٫۵ گیگابایت باشد.');

    hideError();
    clearOutput();
    ui.video.pause();
    if (state.url) URL.revokeObjectURL(state.url);

    state.token += 1;
    state.file = file;
    state.url = URL.createObjectURL(file);
    ui.thumbs.replaceChildren();
    ui.video.src = state.url;
    ui.video.load();
    setStatus('در حال خواندن ویدیو…');
  }

  function failLoad() {
    state.file = null;
    state.token += 1;
    ui.editor.hidden = true;
    ui.fileInfo.hidden = true;
    ui.changeFileBtn.hidden = true;
    ui.dropzone.hidden = false;
    showError('این ویدیو قابل پخش نیست. یک فایل MP4 با کدک H.264 را امتحان کنید.');
  }

  function onMetadata() {
    const { duration, videoWidth, videoHeight } = ui.video;
    if (!Number.isFinite(duration) || !duration || !videoWidth) return failLoad();

    state.duration = duration;
    ui.dropzone.hidden = true;
    ui.editor.hidden = false;
    ui.fileInfo.hidden = false;
    ui.changeFileBtn.hidden = false;
    ui.fileName.textContent = state.file.name;
    ui.fileMeta.textContent =
      `${videoWidth.toLocaleString('fa-IR', { useGrouping: false })}×` +
      `${videoHeight.toLocaleString('fa-IR', { useGrouping: false })}، ` +
      formatSize(state.file.size);
    ui.totalTime.textContent = formatTime(duration);

    resetEdits();
    makeThumbnails();
    setStatus('ویدیو آماده‌ی ویرایش است');
  }

  // انتظار برای یک رویداد رسانه
  function once(element, eventName) {
    return new Promise((resolve, reject) => {
      const done = (event) => {
        element.removeEventListener(eventName, done);
        element.removeEventListener('error', done);
        if (event.type === 'error') reject(new Error('media'));
        else resolve();
      };
      element.addEventListener(eventName, done);
      element.addEventListener('error', done);
    });
  }

  async function makeThumbnails() {
    const { token, duration } = state;
    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'auto';
    try {
      probe.src = state.url;
      await once(probe, 'loadeddata');
      for (let i = 0; i < THUMB_COUNT; i += 1) {
        probe.currentTime = duration * (i + 0.5) / THUMB_COUNT;
        await once(probe, 'seeked');
        if (token !== state.token) break;   // ویدیو عوض شده است
        const canvas = document.createElement('canvas');
        canvas.width = 120;
        canvas.height = Math.round(120 * probe.videoHeight / probe.videoWidth);
        canvas.getContext('2d').drawImage(probe, 0, 0, canvas.width, canvas.height);
        ui.thumbs.append(canvas);
      }
    } catch {
      // تصاویر کوچک ضروری نیستند؛ خط زمان بدون آن‌ها هم کار می‌کند
    } finally {
      probe.removeAttribute('src');
      probe.load();
    }
  }

  /* ---------- پیش‌نمایش: چرخش، قرینه و کراپ ---------- */
  // کادر کراپ نسبت به تصویر «نهایی» (بعد از چرخش) محاسبه می‌شود
  function cropRect() {
    if (state.crop === 'none') return null;
    const { videoWidth: w, videoHeight: h } = ui.video;
    const quarter = state.rotate % 180 !== 0;
    const outW = quarter ? h : w;
    const outH = quarter ? w : h;
    const [a, b] = state.crop.split(':').map(Number);

    let cw = outW;
    let ch = outW * b / a;
    if (ch > outH) { ch = outH; cw = outH * a / b; }
    cw = even(cw);
    ch = even(ch);
    if (cw === even(outW) && ch === even(outH)) return null; // نیازی به کراپ نیست

    return { w: cw, h: ch, x: Math.floor((outW - cw) / 2), y: Math.floor((outH - ch) / 2) };
  }

  function updatePreview() {
    const { videoWidth: w, videoHeight: h } = ui.video;
    const { clientWidth: sw, clientHeight: sh } = ui.stage;
    if (!w || !sw) return;

    const fit = Math.min(sw / w, sh / h);
    ui.video.style.width = `${w * fit}px`;
    ui.video.style.height = `${h * fit}px`;

    const quarter = state.rotate % 180 !== 0;
    const scale = quarter ? Math.min(sw / (h * fit), sh / (w * fit)) : 1;
    ui.frame.style.transform =
      `scale(${state.flipH ? -scale : scale}, ${state.flipV ? -scale : scale}) ` +
      `rotate(${state.rotate}deg)`;

    const crop = cropRect();
    ui.cropBox.hidden = !crop;
    if (!crop) return;
    const width = (quarter ? crop.h : crop.w) / w * 100;
    const height = (quarter ? crop.w : crop.h) / h * 100;
    Object.assign(ui.cropBox.style, {
      width: `${width}%`,
      height: `${height}%`,
      left: `${(100 - width) / 2}%`,
      top: `${(100 - height) / 2}%`
    });
  }

  function syncTools() {
    rotateButtons.forEach((b) =>
      b.setAttribute('aria-pressed', Number(b.dataset.rotate) === state.rotate));
    flipButtons.forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.flip === 'h' ? state.flipH : state.flipV));
    cropButtons.forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.crop === state.crop));
  }

  function applyTransform() {
    clearOutput();
    syncTools();
    updatePreview();
  }

  function resetEdits() {
    Object.assign(state, {
      start: 0, end: state.duration,
      rotate: 0, flipH: false, flipV: false, crop: 'none'
    });
    ui.video.currentTime = 0;
    applyTransform();
    renderTimeline();
    updatePlayhead();
  }

  /* ---------- خط زمان ---------- */
  const percent = (time) => `${state.duration ? time / state.duration * 100 : 0}%`;

  function renderTimeline() {
    ui.timeline.style.setProperty('--start', percent(state.start));
    ui.timeline.style.setProperty('--end', percent(state.end));
    ui.startTime.textContent = formatTime(state.start);
    ui.endTime.textContent = formatTime(state.end);
    ui.selectedTime.textContent = formatTime(state.end - state.start);

    [[ui.startHandle, state.start], [ui.endHandle, state.end]].forEach(([handle, time]) => {
      handle.setAttribute('aria-valuemin', '0');
      handle.setAttribute('aria-valuemax', state.duration.toFixed(1));
      handle.setAttribute('aria-valuenow', time.toFixed(1));
      handle.setAttribute('aria-valuetext', formatTime(time));
    });
  }

  function updatePlayhead() {
    ui.timeline.style.setProperty('--play', percent(ui.video.currentTime));
    ui.currentTime.textContent = formatTime(ui.video.currentTime);
  }

  function setEdge(edge, time) {
    const gap = Math.min(MIN_GAP, state.duration);
    state[edge] = edge === 'start'
      ? clamp(time, 0, state.end - gap)
      : clamp(time, state.start + gap, state.duration);
    ui.video.currentTime = state[edge];
    clearOutput();
    renderTimeline();
  }

  function onTimelinePointer(event) {
    event.preventDefault();
    ui.video.pause();
    const edge = event.target === ui.startHandle ? 'start'
      : event.target === ui.endHandle ? 'end' : null;
    const rect = ui.timeline.getBoundingClientRect();
    const timeAt = (x) => (x - rect.left) / rect.width * state.duration;
    // فاصله‌ی انگشت تا دستگیره حفظ می‌شود تا با یک لمس نپرد
    const offset = edge ? state[edge] - timeAt(event.clientX) : 0;

    const move = (e) => {
      const time = timeAt(e.clientX) + offset;
      if (edge) setEdge(edge, time);
      else ui.video.currentTime = clamp(time, 0, state.duration);
    };
    const stop = () => {
      ui.timeline.removeEventListener('pointermove', move);
      ui.timeline.removeEventListener('pointerup', stop);
      ui.timeline.removeEventListener('pointercancel', stop);
    };

    ui.timeline.setPointerCapture(event.pointerId);
    ui.timeline.addEventListener('pointermove', move);
    ui.timeline.addEventListener('pointerup', stop);
    ui.timeline.addEventListener('pointercancel', stop);
    if (!edge) move(event);
  }

  function onHandleKey(edge, event) {
    const step = event.shiftKey ? 1 : 0.1;
    const targets = {
      ArrowLeft: state[edge] - step, ArrowDown: state[edge] - step,
      ArrowRight: state[edge] + step, ArrowUp: state[edge] + step,
      Home: 0, End: state.duration
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    setEdge(edge, targets[event.key]);
  }

  /* ---------- پخش (فقط بازه‌ی انتخاب‌شده) ---------- */
  function togglePlay() {
    const { video } = ui;
    if (!video.paused) return video.pause();
    if (video.currentTime < state.start - 0.05 || video.currentTime >= state.end - 0.05) {
      video.currentTime = state.start;
    }
    video.play().catch(() => showError('پخش ویدیو ممکن نشد.'));
  }

  function tick() {
    if (ui.video.paused) return;
    if (ui.video.currentTime >= state.end) {
      ui.video.pause();
      ui.video.currentTime = state.end;
    }
    updatePlayhead();
    frameRequest = requestAnimationFrame(tick);
  }

  function setPlayIcon(playing) {
    ui.playIcon.setAttribute('href', playing ? '#i-pause' : '#i-play');
    ui.playBtn.setAttribute('aria-label', playing ? 'توقف' : 'پخش');
  }

  /* ---------- خروجی ---------- */
  function errorMessage(error) {
    if (error?.code === 'LOAD') {
      return 'دریافت موتور پردازش ناموفق بود. اتصال اینترنت را بررسی کنید.';
    }
    if (/memory|OOM|allocation/i.test(String(error?.message || error))) {
      return 'حافظه‌ی دستگاه کافی نیست. ویدیوی کوچک‌تر یا بازه‌ی کوتاه‌تری انتخاب کنید.';
    }
    return 'ساخت خروجی ناموفق بود. ممکن است فرمت این ویدیو پشتیبانی نشود.';
  }

  async function exportVideo() {
    if (!state.file || state.busy) return;
    if (!window.NexusFFmpeg) {
      return showError('موتور پردازش بارگذاری نشده است. برنامه را دوباره باز کنید.');
    }

    hideError();
    clearOutput();
    ui.video.pause();
    state.cancelled = false;
    setBusy(true);
    setStatus('در حال آماده‌سازی…');

    try {
      const { file, start, end, duration, rotate, flipH, flipV } = state;
      const { blob, ext } = await window.NexusFFmpeg.run({
        file, start, end, duration, rotate, flipH, flipV,
        crop: cropRect(),
        onStatus: setStatus,
        onProgress: setProgress
      });
      if (state.cancelled) return;

      state.output = { blob, name: `nexuscut-${Date.now()}.${ext}` };
      state.outputUrl = URL.createObjectURL(blob);
      ui.downloadBtn.href = state.outputUrl;
      ui.downloadBtn.download = state.output.name;
      ui.downloadBtn.hidden = false;
      setProgress(1);
      setStatus(`خروجی آماده است (${formatSize(blob.size)})`);
    } catch (error) {
      setProgress(0);
      if (!state.cancelled) {
        console.error(error);
        showError(errorMessage(error));
      }
    } finally {
      if (state.cancelled) setStatus('پردازش لغو شد');
      setBusy(false);
    }
  }

  /* ---------- ذخیره در اپ اندروید ---------- */
  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  async function saveNative() {
    const { Filesystem, Share } = window.Capacitor.Plugins;
    if (!Filesystem || !Share) return showError('ذخیره‌سازی در این نسخه‌ی اپ فعال نیست.');

    const { blob, name } = state.output;
    const target = { path: name, directory: 'CACHE' };
    const chunk = 3 * 1024 * 1024;  // تکه‌تکه تا حافظه پر نشود
    setBusy(true, false);
    setStatus('در حال ذخیره‌ی ویدیو…');

    try {
      for (let offset = 0; offset < blob.size; offset += chunk) {
        const data = await toBase64(blob.slice(offset, offset + chunk));
        if (offset === 0) await Filesystem.writeFile({ ...target, data });
        else await Filesystem.appendFile({ ...target, data });
        setProgress((offset + chunk) / blob.size);
      }
      const { uri } = await Filesystem.getUri(target);
      setBusy(false);
      await Share.share({ files: [uri] });
      setStatus('ویدیو آماده‌ی ذخیره یا ارسال است');
    } catch (error) {
      // بستن پنجره‌ی اشتراک‌گذاری خطا حساب نمی‌شود
      if (!/cancel/i.test(String(error?.message))) {
        showError('ذخیره‌ی ویدیو ناموفق بود. فضای خالی دستگاه را بررسی کنید.');
      }
    } finally {
      setBusy(false);
    }
  }

  /* ---------- رویدادها ---------- */
  ui.fileInput.addEventListener('change', () => {
    loadFile(ui.fileInput.files[0]);
    ui.fileInput.value = '';  // انتخاب دوباره‌ی همان فایل ممکن باشد
  });
  ui.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ui.fileInput.click(); }
  });
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    ui.dropzone.classList.add('dragover');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) ui.dropzone.classList.remove('dragover');
  });
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    ui.dropzone.classList.remove('dragover');
    loadFile(e.dataTransfer?.files[0]);
  });

  ui.video.addEventListener('loadedmetadata', onMetadata);
  ui.video.addEventListener('error', () => { if (state.file) failLoad(); });
  ui.video.addEventListener('timeupdate', updatePlayhead);
  ui.video.addEventListener('seeked', updatePlayhead);
  ui.video.addEventListener('play', () => {
    setPlayIcon(true);
    cancelAnimationFrame(frameRequest);
    tick();
  });
  ui.video.addEventListener('pause', () => setPlayIcon(false));
  ui.video.addEventListener('click', togglePlay);
  ui.playBtn.addEventListener('click', togglePlay);

  ui.timeline.addEventListener('pointerdown', onTimelinePointer);
  ui.startHandle.addEventListener('keydown', (e) => onHandleKey('start', e));
  ui.endHandle.addEventListener('keydown', (e) => onHandleKey('end', e));

  rotateButtons.forEach((button) => button.addEventListener('click', () => {
    const angle = Number(button.dataset.rotate);
    state.rotate = state.rotate === angle ? 0 : angle;  // لمس دوباره = لغو
    applyTransform();
  }));
  flipButtons.forEach((button) => button.addEventListener('click', () => {
    const key = button.dataset.flip === 'h' ? 'flipH' : 'flipV';
    state[key] = !state[key];
    applyTransform();
  }));
  cropButtons.forEach((button) => button.addEventListener('click', () => {
    state.crop = button.dataset.crop;
    applyTransform();
  }));

  ui.resetBtn.addEventListener('click', resetEdits);
  ui.exportBtn.addEventListener('click', exportVideo);
  ui.cancelBtn.addEventListener('click', () => {
    state.cancelled = true;
    window.NexusFFmpeg?.cancel();
  });
  ui.closeErrorBtn.addEventListener('click', hideError);
  ui.downloadBtn.addEventListener('click', (e) => {
    if (!isNative() || !state.output) return;  // در مرورگر، دانلود عادی
    e.preventDefault();
    if (!state.busy) saveNative();
  });

  new ResizeObserver(updatePreview).observe(ui.stage);
})();
