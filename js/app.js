/* ==========================================================
   Nexus Cut — منطق رابط کاربری (نسخه ۱٫۱)

   قرارداد با js/ffmpeg-worker.js:
     NexusFFmpeg.probe({ file, onStatus, onProgress }) => { duration, width, height }
     NexusFFmpeg.run({ file, start, end, duration, rotate, flipH, flipV,
                       crop, onStatus, onProgress }) => { blob, ext }
     NexusFFmpeg.cancel()

   آیکون برنامه فعلاً پیش‌فرض است و بعداً قابل تعویض است.
   ========================================================== */
(() => {
  'use strict';

  const MIN_GAP = 0.2;
  const MAX_SIZE = 1.5 * 1024 * 1024 * 1024;
  const BIG_SIZE = 500 * 1024 * 1024;
  const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|ts)$/i;

  const ui = Object.fromEntries(
    Array.from(document.querySelectorAll('[id]'), (el) => [el.id, el]));
  const rotateButtons = document.querySelectorAll('[data-rotate]');
  const flipButtons = document.querySelectorAll('[data-flip]');
  const cropButtons = document.querySelectorAll('[data-crop]');

  const state = {
    file: null, lastFile: null, url: null, output: null, outputUrl: null,
    duration: 0, width: 0, height: 0, preview: false,
    start: 0, end: 0, rotate: 0, flipH: false, flipV: false, crop: 'none',
    busy: false, cancelled: false, token: 0
  };
  let frameRequest = 0;

  const plugins = () => window.Capacitor?.Plugins || {};
  const isNative = () => Boolean(window.Capacitor?.isNativePlatform?.());
  const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
  const even = (n) => Math.floor(n / 2) * 2;
  const faNumber = (n, digits = 0) =>
    n.toLocaleString('fa-IR', { maximumFractionDigits: digits, useGrouping: false });
  const formatSize = (bytes) => `${faNumber(bytes / 1048576, 1)} مگابایت`;

  function formatTime(seconds) {
    const tenths = Math.max(0, Math.round(seconds * 10));
    const total = Math.floor(tenths / 10);
    const pad = (n) => String(n).padStart(2, '0');
    const hours = Math.floor(total / 3600);
    const base = `${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}.${tenths % 10}`;
    return hours ? `${hours}:${base}` : base;
  }

  /* ---------- وضعیت و خطا ---------- */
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

  function showLoadError(message) {
    if (!ui.editor.hidden) return showError(message);
    ui.loadErrorText.textContent = message;
    ui.loadError.hidden = false;
    ui.statusText.textContent = 'خطا رخ داد';
  }

  function setBusy(busy, cancellable = true) {
    state.busy = busy;
    ui.overlay.hidden = !busy;
    ui.exportBtn.disabled = busy;
    ui.cancelBtn.hidden = !cancellable;
  }

  function clearOutput() {
    if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
    state.outputUrl = state.output = null;
    ui.downloadBtn.hidden = true;
    ui.downloadBtn.removeAttribute('href');
    setProgress(0);
  }

  /* ---------- بارگذاری ---------- */
  // آزاد کردن ویدیوی فعلی و برگشت به صفحه‌ی انتخاب
  function release() {
    state.token += 1;
    ui.video.pause();
    ui.video.removeAttribute('src');
    ui.video.load();
    if (state.url) URL.revokeObjectURL(state.url);
    state.url = state.file = null;
    ui.thumbs.replaceChildren();
    clearOutput();
    ui.picker.hidden = false;
    ui.editor.hidden = ui.fileInfo.hidden = ui.clearBtn.hidden = true;
  }

  // نوع خالی (رایج در اندروید) دلیل رد کردن فایل نیست
  function validate(file) {
    if (!file.size) return 'فایل خالی است یا خوانده نشد (حجم صفر).';
    if (file.size > MAX_SIZE) {
      return `حجم فایل ${formatSize(file.size)} است و از سقف ۱٫۵ گیگابایت بیشتر است.`;
    }
    if (file.type && !file.type.startsWith('video/') && !VIDEO_EXT.test(file.name)) {
      return `این فایل ویدیو نیست (نوع: ${file.type}).`;
    }
    return '';
  }

  function mediaErrorText(error) {
    const reasons = {
      2: 'خواندن فایل ناموفق بود',
      3: 'رمزگشایی کدک ناموفق بود',
      4: 'مرورگر این فرمت یا کدک را پشتیبانی نمی‌کند'
    };
    const detail = error?.message ? `: ${error.message}` : '';
    return `${reasons[error?.code] || 'خطای پخش'} (کد ${error?.code ?? '-'}${detail}).`;
  }

  // صبر تا ابعاد و مدت ویدیو معلوم شود؛ بعضی دستگاه‌ها ابعاد را دیر گزارش می‌دهند
  function readPreview(url) {
    const { video } = ui;
    const events = ['loadedmetadata', 'loadeddata', 'durationchange', 'resize',
      'canplay', 'error'];

    return new Promise((resolve, reject) => {
      let timer = 0;
      const finish = (error) => {
        clearTimeout(timer);
        events.forEach((name) => video.removeEventListener(name, check));
        if (error) reject(error);
        else resolve({ duration: video.duration, width: video.videoWidth, height: video.videoHeight });
      };
      const check = (event) => {
        if (event.type === 'error') finish(new Error(mediaErrorText(video.error)));
        else if (video.duration === Infinity) video.currentTime = 1e7; // WebM بدون مدت
        else if (video.videoWidth && video.duration > 0) finish();
      };
      timer = setTimeout(() => finish(new Error('پیش‌نمایش در ۱۰ ثانیه آماده نشد.')), 10000);
      events.forEach((name) => video.addEventListener(name, check));
      video.src = url;
      video.load();
    });
  }

  async function loadFile(file) {
    if (!file || state.busy) return;
    state.lastFile = file;
    const problem = validate(file);
    if (problem) return showLoadError(problem);

    release();
    hideError();
    ui.loadError.hidden = true;
    state.cancelled = false;
    setBusy(true, false);
    setStatus('در حال خواندن ویدیو…');

    try {
      try {
        await file.slice(0, 1024).arrayBuffer();
      } catch (error) {
        throw new Error(`فایل از حافظه خوانده نشد (${error.name}). انتخابگر اندروید را امتحان کنید.`);
      }
      state.file = file;
      state.url = URL.createObjectURL(file);

      let meta;
      let preview = true;
      try {
        meta = await readPreview(state.url);
      } catch (previewError) {
        // مرورگر نتوانست؛ ffmpeg کدک‌های بیشتری را می‌شناسد
        preview = false;
        ui.video.removeAttribute('src');
        ui.video.load();
        setBusy(true);
        try {
          meta = await window.NexusFFmpeg.probe({ file, onStatus: setStatus, onProgress: setProgress });
        } catch (probeError) {
          const why = probeError.code === 'LOAD'
            ? 'دریافت موتور ناموفق بود؛ اینترنت را بررسی کنید'
            : probeError.message;
          throw new Error(`${previewError.message} موتور ffmpeg هم فایل را باز نکرد: ${why}`);
        }
      }
      openEditor(meta, preview);
    } catch (error) {
      release();
      if (state.cancelled) setStatus('لغو شد');
      else showLoadError(error.message);
    } finally {
      setBusy(false);
      setProgress(0);
    }
  }

  function openEditor({ duration, width, height }, preview) {
    Object.assign(state, { duration, width, height, preview });
    ui.picker.hidden = true;
    ui.editor.hidden = ui.fileInfo.hidden = ui.clearBtn.hidden = false;
    ui.frame.hidden = !preview;
    ui.noPreview.hidden = preview;
    ui.playBtn.disabled = ui.setStartBtn.disabled = ui.setEndBtn.disabled = !preview;
    ui.fileName.textContent = state.file.name;
    ui.fileMeta.textContent =
      `${faNumber(width)}×${faNumber(height)}، ${formatSize(state.file.size)}`;
    ui.totalTime.textContent = formatTime(duration);
    resetEdits();
    if (preview) makeThumbnails();
    setStatus(state.file.size > BIG_SIZE
      ? 'فایل بزرگ است؛ پردازش ممکن است کند باشد' : 'ویدیو آماده‌ی ویرایش است');
  }

  // انتخابگر بومی اندروید (پلاگین FilePicker)
  async function pickNative() {
    if (state.busy) return;
    try {
      const { files } = await plugins().FilePicker.pickVideos({ limit: 1 });
      const picked = files[0];
      if (!picked) return;
      if (picked.size > MAX_SIZE) return showLoadError('حجم ویدیو بیشتر از ۱٫۵ گیگابایت است.');
      setBusy(true, false);
      setStatus('در حال دریافت فایل…');
      const response = await fetch(window.Capacitor.convertFileSrc(picked.path));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      setBusy(false);
      await loadFile(new File([blob], picked.name, { type: picked.mimeType || '' }));
    } catch (error) {
      setBusy(false);
      if (!/cancel/i.test(error.message)) showLoadError(`انتخاب فایل ناموفق بود: ${error.message}`);
    }
  }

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
    const { token, duration, url } = state;
    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'auto';
    try {
      probe.src = url;
      await once(probe, 'loadeddata');
      for (let i = 0; i < 8 && token === state.token; i += 1) {
        probe.currentTime = duration * (i + 0.5) / 8;
        await once(probe, 'seeked');
        if (token !== state.token) break;
        const canvas = document.createElement('canvas');
        canvas.width = 120;
        canvas.height = Math.round(120 * probe.videoHeight / probe.videoWidth) || 68;
        canvas.getContext('2d').drawImage(probe, 0, 0, canvas.width, canvas.height);
        ui.thumbs.append(canvas);
      }
    } catch {
      // تصاویر کوچک ضروری نیستند
    } finally {
      probe.removeAttribute('src');
      probe.load();
    }
  }

  /* ---------- پیش‌نمایش ---------- */
  function cropRect() {
    if (state.crop === 'none') return null;
    const quarter = state.rotate % 180 !== 0;
    const outW = quarter ? state.height : state.width;
    const outH = quarter ? state.width : state.height;
    const [a, b] = state.crop.split(':').map(Number);
    let w = outW;
    let h = outW * b / a;
    if (h > outH) { h = outH; w = outH * a / b; }
    w = even(w);
    h = even(h);
    if (w === even(outW) && h === even(outH)) return null;
    return { w, h, x: Math.floor((outW - w) / 2), y: Math.floor((outH - h) / 2) };
  }

  function updatePreview() {
    const { width: w, height: h } = state;
    const { clientWidth: sw, clientHeight: sh } = ui.stage;
    if (!state.preview || !w || !sw) return;
    const fit = Math.min(sw / w, sh / h);
    ui.video.style.width = `${w * fit}px`;
    ui.video.style.height = `${h * fit}px`;

    const quarter = state.rotate % 180 !== 0;
    const scale = quarter ? Math.min(sw / (h * fit), sh / (w * fit)) : 1;
    ui.frame.style.transform =
      `scale(${state.flipH ? -scale : scale}, ${state.flipV ? -scale : scale}) rotate(${state.rotate}deg)`;

    const crop = cropRect();
    ui.cropBox.hidden = !crop;
    if (!crop) return;
    const width = (quarter ? crop.h : crop.w) / w * 100;
    const height = (quarter ? crop.w : crop.h) / h * 100;
    Object.assign(ui.cropBox.style, {
      width: `${width}%`, height: `${height}%`,
      left: `${(100 - width) / 2}%`, top: `${(100 - height) / 2}%`
    });
  }

  function applyTransform() {
    clearOutput();
    rotateButtons.forEach((b) =>
      b.setAttribute('aria-pressed', Number(b.dataset.rotate) === state.rotate));
    flipButtons.forEach((b) =>
      b.setAttribute('aria-pressed', b.dataset.flip === 'h' ? state.flipH : state.flipV));
    cropButtons.forEach((b) => b.setAttribute('aria-pressed', b.dataset.crop === state.crop));
    updatePreview();
  }

  function resetEdits() {
    Object.assign(state, {
      start: 0, end: state.duration, rotate: 0, flipH: false, flipV: false, crop: 'none'
    });
    if (state.preview) ui.video.currentTime = 0;
    applyTransform();
    renderTimeline();
    updatePlayhead();
  }

  /* ---------- خط زمان و پخش ---------- */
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
    const time = state.preview ? ui.video.currentTime : 0;
    ui.timeline.style.setProperty('--play', percent(time));
    ui.currentTime.textContent = formatTime(time);
  }

  function seek(time) {
    if (state.preview) ui.video.currentTime = clamp(time, 0, state.duration);
  }

  function setEdge(edge, time) {
    const gap = Math.min(MIN_GAP, state.duration);
    state[edge] = edge === 'start'
      ? clamp(time, 0, state.end - gap)
      : clamp(time, state.start + gap, state.duration);
    seek(state[edge]);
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
    const offset = edge ? state[edge] - timeAt(event.clientX) : 0;
    const move = (e) => {
      const time = timeAt(e.clientX) + offset;
      if (edge) setEdge(edge, time);
      else seek(time);
    };
    const stop = () => {
      ['pointermove', 'pointerup', 'pointercancel'].forEach((name) =>
        ui.timeline.removeEventListener(name, name === 'pointermove' ? move : stop));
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
      ArrowLeft: state[edge] - step, ArrowRight: state[edge] + step,
      Home: 0, End: state.duration
    };
    if (!(event.key in targets)) return;
    event.preventDefault();
    setEdge(edge, targets[event.key]);
  }

  function togglePlay() {
    const { video } = ui;
    if (!state.preview) return;
    if (!video.paused) return video.pause();
    if (video.currentTime < state.start - 0.05 || video.currentTime >= state.end - 0.05) {
      video.currentTime = state.start;
    }
    video.play().catch((error) => showError(`پخش ممکن نشد: ${error.message}`));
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

  /* ---------- خروجی و ذخیره ---------- */
  async function exportVideo() {
    if (!state.file || state.busy) return;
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
        crop: cropRect(), onStatus: setStatus, onProgress: setProgress
      });
      if (state.cancelled) return;
      state.output = { blob, name: `nexuscut-${Date.now()}.${ext}` };
      state.outputUrl = URL.createObjectURL(blob);
      ui.downloadBtn.href = state.outputUrl;
      ui.downloadBtn.download = state.output.name;
      ui.downloadBtn.hidden = false;
      setProgress(1);
      setStatus(`خروجی آماده است (${formatSize(blob.size)})`);
      ui.downloadBtn.scrollIntoView({ block: 'nearest' });
    } catch (error) {
      setProgress(0);
      if (state.cancelled) return;
      console.error(error);
      const text = String(error.message);
      if (error.code === 'LOAD') showError('دریافت موتور پردازش ناموفق بود. اینترنت را بررسی کنید.');
      else if (/memory|OOM|allocation/i.test(text)) showError('حافظه‌ی دستگاه کافی نیست. ویدیو یا بازه‌ی کوچک‌تری انتخاب کنید.');
      else showError(`ساخت خروجی ناموفق بود: ${text.split('\n').pop().slice(0, 160)}`);
    } finally {
      if (state.cancelled) setStatus('پردازش لغو شد');
      setBusy(false);
    }
  }

  const toBase64 = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

  // ذخیره و اشتراک‌گذاری در اندروید، تکه‌تکه تا حافظه پر نشود
  async function saveNative() {
    const { Filesystem, Share } = plugins();
    if (!Filesystem || !Share) return showError('ذخیره‌سازی در این نسخه‌ی اپ فعال نیست.');
    const { blob, name } = state.output;
    const target = { path: name, directory: 'CACHE' };
    const chunk = 3 * 1024 * 1024;
    setBusy(true, false);
    setStatus('در حال آماده‌سازی فایل…');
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
      setStatus('فایل به پنجره‌ی اشتراک‌گذاری فرستاده شد');
    } catch (error) {
      if (!/cancel/i.test(error.message)) showError(`ذخیره ناموفق بود: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  /* ---------- رویدادها ---------- */
  const on = (element, name, handler) => element.addEventListener(name, handler);

  on(ui.fileInput, 'change', () => {
    loadFile(ui.fileInput.files[0]);
    ui.fileInput.value = '';
  });
  on(ui.dropzone, 'keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ui.fileInput.click(); }
  });
  on(document, 'dragover', (e) => { e.preventDefault(); ui.dropzone.classList.add('dragover'); });
  on(document, 'dragleave', (e) => {
    if (!e.relatedTarget) ui.dropzone.classList.remove('dragover');
  });
  on(document, 'drop', (e) => {
    e.preventDefault();
    ui.dropzone.classList.remove('dragover');
    loadFile(e.dataTransfer?.files[0]);
  });
  on(ui.nativePickBtn, 'click', pickNative);
  on(ui.retryBtn, 'click', () => (state.lastFile ? loadFile(state.lastFile) : ui.fileInput.click()));
  on(ui.clearBtn, 'click', () => {
    release();
    hideError();
    state.lastFile = null;
    setStatus('آماده');
  });

  on(ui.video, 'timeupdate', updatePlayhead);
  on(ui.video, 'seeked', updatePlayhead);
  on(ui.video, 'play', () => { setPlayIcon(true); cancelAnimationFrame(frameRequest); tick(); });
  on(ui.video, 'pause', () => setPlayIcon(false));
  on(ui.video, 'click', togglePlay);
  on(ui.playBtn, 'click', togglePlay);

  on(ui.timeline, 'pointerdown', onTimelinePointer);
  on(ui.startHandle, 'keydown', (e) => onHandleKey('start', e));
  on(ui.endHandle, 'keydown', (e) => onHandleKey('end', e));
  on(ui.setStartBtn, 'click', () => setEdge('start', ui.video.currentTime));
  on(ui.setEndBtn, 'click', () => setEdge('end', ui.video.currentTime));

  rotateButtons.forEach((button) => on(button, 'click', () => {
    const angle = Number(button.dataset.rotate);
    state.rotate = state.rotate === angle ? 0 : angle;
    applyTransform();
  }));
  flipButtons.forEach((button) => on(button, 'click', () => {
    const key = button.dataset.flip === 'h' ? 'flipH' : 'flipV';
    state[key] = !state[key];
    applyTransform();
  }));
  cropButtons.forEach((button) => on(button, 'click', () => {
    state.crop = button.dataset.crop;
    applyTransform();
  }));

  on(ui.resetBtn, 'click', resetEdits);
  on(ui.exportBtn, 'click', exportVideo);
  on(ui.cancelBtn, 'click', () => { state.cancelled = true; window.NexusFFmpeg.cancel(); });
  on(ui.closeErrorBtn, 'click', hideError);
  on(ui.downloadBtn, 'click', (e) => {
    if (!isNative() || !state.output) return;
    e.preventDefault();
    if (!state.busy) saveNative();
  });
  on(ui.helpBtn, 'click', () => ui.helpDialog.showModal());

  // میان‌برهای صفحه‌کلید
  on(document, 'keydown', (e) => {
    if (state.busy || ui.editor.hidden || ui.helpDialog.open || e.ctrlKey || e.metaKey) return;
    if (e.code === 'Space' && !e.target.closest('button, a, label')) {
      e.preventDefault();
      togglePlay();
    } else if (e.code === 'KeyR') {
      state.rotate = (state.rotate + 90) % 360;
      applyTransform();
    }
  });

  new ResizeObserver(updatePreview).observe(ui.stage);

  /* ---------- راه‌اندازی ---------- */
  if (isNative()) {
    ui.downloadText.textContent = 'ذخیره و اشتراک‌گذاری';
    ui.nativePickBtn.hidden = !plugins().FilePicker;
    plugins().StatusBar?.setStyle({ style: 'DARK' }).catch(() => {});
  }
  try {
    if (!localStorage.getItem('nexus-help-seen')) {
      ui.helpDialog.showModal();
      localStorage.setItem('nexus-help-seen', '1');
    }
  } catch {
    // حافظه‌ی مرورگر در دسترس نیست؛ راهنما از دکمه‌ی بالا باز می‌شود
  }
})();
