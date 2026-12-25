/* Nexus Cut 2.0 — منطق رابط کاربری */
(() => {
  'use strict';
  const native = window.NexusNative;
  const ui = Object.fromEntries(Array.from(document.querySelectorAll('[id]'), (e) => [e.id, e]));
  const all = (s) => document.querySelectorAll(s);
  const on = (el, name, fn) => el.addEventListener(name, fn);
  const clamp = (n, a, b) => Math.min(Math.max(n, a), b);
  const even = (n) => Math.round(n / 2) * 2;
  const fa = (n, d = 0) => n.toLocaleString('fa-IR', { maximumFractionDigits: d });
  const mb = (bytes) => `${fa(bytes / 1048576, 1)} مگابایت`;
  const time = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${(s % 60).toFixed(1).padStart(4, '0')}`;

  const PRESETS = [
    { name: 'بدون فشرده‌سازی', note: 'کیفیت اصلی', factor: 1, short: 0, fps: 0, max: Infinity },
    { name: 'فشرده‌سازی کم', note: 'کیفیت بسیار خوب', factor: 0.7, short: 0, fps: 0, max: Infinity },
    { name: 'فشرده‌سازی متوسط', note: 'حداکثر 720p و ۳۰ فریم', factor: 0.45, short: 720, fps: 30, max: 3500000 },
    { name: 'فشرده‌سازی زیاد', note: 'حداکثر 480p و ۲۴ فریم', factor: 0.22, short: 480, fps: 24, max: 1400000 }
  ];

  const state = {};
  let crop;
  let preset = 0;
  let outputUri = null;
  let frameRequest = 0;

  const quarter = () => state.rotate % 180 !== 0;
  const cropRect = () => (state.crop === 'none' ? null : crop.get());

  function showError(text) {
    ui.errorText.textContent = text;
    ui.errorToast.hidden = false;
  }

  function busy(text, cancellable = false) {
    ui.overlay.hidden = !text;
    ui.overlayText.textContent = text || '';
    ui.cancelBtn.hidden = !cancellable;
    progress(0);
  }

  function progress(ratio) {
    const value = Math.round(ratio * 100);
    ui.progressBar.value = value;
    ui.progressBar.hidden = !value;
    ui.progressText.textContent = value ? `${value}%` : '';
    if (value >= 99) ui.cancelBtn.hidden = true;
  }

  /* ---------- باز کردن ویدیو ---------- */
  function loadPreview(url) {
    const { video } = ui;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        video.removeEventListener('loadeddata', done);
        video.removeEventListener('error', done);
        resolve(video.videoWidth > 0);
      };
      const timer = setTimeout(done, 6000);
      on(video, 'loadeddata', done);
      on(video, 'error', done);
      video.src = url;
      video.load();
    });
  }

  async function pick() {
    if (!native.isNative) return ui.fileInput.click();
    try {
      const file = await native.pickVideo();
      if (file) await open(file);
    } catch (error) {
      busy('');
      showError(`ویدیو باز نشد: ${error.message}`);
    }
  }

  async function open(file) {
    busy('در حال باز کردن ویدیو…');
    let preview = await loadPreview(file.url);
    let { url } = file;
    // راه دوم برای دستگاه‌هایی که پخش مستقیم را پشتیبانی نمی‌کنند
    if (!preview && native.isNative && file.size < 300 * 1048576) {
      url = URL.createObjectURL(await (await fetch(file.url)).blob());
      preview = await loadPreview(url);
    }
    const { video } = ui;
    const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : file.duration;
    const width = preview ? video.videoWidth : file.width;
    const height = preview ? video.videoHeight : file.height;
    busy('');
    if (!duration || !width || !height) return showError('این ویدیو باز نشد. ممکن است فایل آسیب دیده باشد.');

    Object.assign(state, { file, url, preview, duration, width, height });
    ui.homeScreen.hidden = true;
    ui.editorScreen.hidden = false;
    ui.frame.hidden = !preview;
    ui.noPreview.hidden = preview;
    ui.playBtn.disabled = !preview;
    ui.fileMeta.textContent = `${fa(width)}×${fa(height)}، ${mb(file.size)}`;
    ui.totalTime.textContent = time(duration);
    ui.textLayer.width = width;
    ui.textLayer.height = height;
    reset();
    showTab('trim');
    thumbnails(url);
  }

  async function thumbnails(url) {
    ui.thumbs.replaceChildren();
    if (!state.preview) return;
    const probe = document.createElement('video');
    probe.muted = true;
    probe.preload = 'auto';
    const wait = (name) => new Promise((ok, no) => {
      probe.addEventListener(name, ok, { once: true });
      setTimeout(no, 3000);
    });
    try {
      probe.src = url;
      await wait('loadeddata');
      for (let i = 0; i < 8 && state.url === url; i += 1) {
        probe.currentTime = state.duration * (i + 0.5) / 8;
        await wait('seeked');
        if (state.url !== url) break;
        const canvas = document.createElement('canvas');
        canvas.width = 96;
        canvas.height = Math.round(96 * probe.videoHeight / probe.videoWidth);
        canvas.getContext('2d').drawImage(probe, 0, 0, canvas.width, canvas.height);
        ui.thumbs.append(canvas);
      }
    } catch { /* تصاویر کوچک ضروری نیستند */ }
    probe.removeAttribute('src');
    probe.load();
  }

  function close() {
    ui.video.pause();
    ui.video.removeAttribute('src');
    ui.video.load();
    if (state.url?.startsWith('blob:')) URL.revokeObjectURL(state.url);
    state.url = state.file = null;
    ui.editorScreen.hidden = true;
    ui.homeScreen.hidden = false;
  }

  /* ---------- پیش‌نمایش ---------- */
  function outputSize(short = 0) {
    const r = cropRect() || { w: 1, h: 1 };
    let w = state.width * r.w;
    let h = state.height * r.h;
    if (quarter()) [w, h] = [h, w];
    const scale = short && Math.min(w, h) > short ? short / Math.min(w, h) : 1;
    return { w: even(w * scale), h: even(h * scale), scaled: scale < 1 };
  }

  // متن در مختصات خروجی رسم می‌شود (برای پیش‌نمایش و خروجی یکسان)
  function drawText(ctx, w, h) {
    const text = ui.textInput.value.trim();
    if (!text) return;
    const size = Math.min(w, h) * ui.textSize.value / 100;
    const y = { top: -h / 2 + size, middle: 0, bottom: h / 2 - size }[state.textPos];
    ctx.font = `700 ${size}px Vazirmatn, sans-serif`;
    ctx.direction = 'rtl';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,.8)';
    ctx.shadowBlur = size / 6;
    ctx.fillStyle = ui.textColor.value;
    ctx.fillText(text, 0, y, w * 0.94);
  }

  function renderText() {
    const ctx = ui.textLayer.getContext('2d');
    ctx.clearRect(0, 0, state.width, state.height);
    const r = cropRect() || { x: 0, y: 0, w: 1, h: 1 };
    let w = r.w * state.width;
    let h = r.h * state.height;
    ctx.save();
    ctx.translate((r.x + r.w / 2) * state.width, (r.y + r.h / 2) * state.height);
    ctx.rotate(-state.rotate * Math.PI / 180);
    ctx.scale(state.flipH ? -1 : 1, state.flipV ? -1 : 1);
    if (quarter()) [w, h] = [h, w];
    drawText(ctx, w, h);
    ctx.restore();
  }

  function fitScale() {
    const fw = ui.frame.offsetWidth;
    const fh = ui.frame.offsetHeight;
    return quarter() && fw ? Math.min(ui.stage.clientWidth / fh, ui.stage.clientHeight / fw) : 1;
  }

  function layout() {
    const { clientWidth: sw, clientHeight: sh } = ui.stage;
    if (!state.preview || !sw) return;
    const fit = Math.min(sw / state.width, sh / state.height);
    ui.video.style.width = ui.textLayer.style.width = `${state.width * fit}px`;
    ui.video.style.height = ui.textLayer.style.height = `${state.height * fit}px`;
    const s = fitScale();
    ui.frame.style.transform =
      `scale(${state.flipH ? -s : s}, ${state.flipV ? -s : s}) rotate(${state.rotate}deg)`;
    renderText();
  }

  const press = (selector, test) => all(selector).forEach((b) => b.setAttribute('aria-pressed', test(b.dataset)));

  function sync() {
    press('[data-crop]', (d) => d.crop === state.crop);
    press('[data-flip]', (d) => (d.flip === 'h' ? state.flipH : state.flipV));
    press('[data-speed]', (d) => Number(d.speed) === state.speed);
    press('[data-textpos]', (d) => d.textpos === state.textPos);
    ui.cropBox.hidden = state.crop === 'none';
    ui.video.playbackRate = state.speed;
    ui.video.muted = ui.mute.checked;
    const c = state.color;
    ui.video.style.filter = `brightness(${c.brightness}%) contrast(${c.contrast}%) saturate(${c.saturation}%)`;
    layout();
  }

  function applyCrop(mode) {
    state.crop = mode;
    if (mode === 'free') crop.setRatio(null);
    else if (mode !== 'none') {
      const [a, b] = mode.split(':').map(Number);
      crop.setRatio((quarter() ? b / a : a / b) * state.height / state.width);
    }
    sync();
  }

  function reset() {
    Object.assign(state, {
      start: 0, end: state.duration, rotate: 0, flipH: false, flipV: false,
      speed: 1, crop: 'none', textPos: 'bottom',
      color: { brightness: 100, contrast: 100, saturation: 100 }
    });
    all('[data-color]').forEach((input) => { input.value = 100; });
    ui.mute.checked = false;
    ui.textInput.value = '';
    ui.video.currentTime = 0;
    sync();
    timeline();
  }

  function showTab(name) {
    press('[data-tab]', (d) => d.tab === name);
    all('[data-panel]').forEach((p) => { p.hidden = p.dataset.panel !== name; });
    ui.cropBox.style.pointerEvents = name === 'crop' ? '' : 'none';
    layout();
  }

  /* ---------- خط زمان و پخش ---------- */
  function playhead() {
    const t = ui.video.currentTime || 0;
    ui.currentTime.textContent = time(t);
    ui.timeline.style.setProperty('--play', `${t / state.duration * 100}%`);
  }

  function timeline() {
    ui.timeline.style.setProperty('--start', `${state.start / state.duration * 100}%`);
    ui.timeline.style.setProperty('--end', `${state.end / state.duration * 100}%`);
    ui.selectedTime.textContent = time(state.end - state.start);
    playhead();
  }

  function setEdge(edge, t) {
    const gap = Math.min(0.3, state.duration);
    state[edge] = edge === 'start' ? clamp(t, 0, state.end - gap) : clamp(t, state.start + gap, state.duration);
    ui.video.currentTime = state[edge];
    timeline();
  }

  function drag(event) {
    event.preventDefault();
    ui.video.pause();
    const edge = event.target === ui.startHandle ? 'start' : event.target === ui.endHandle ? 'end' : null;
    const box = ui.timeline.getBoundingClientRect();
    const move = (e) => {
      const t = clamp((e.clientX - box.left) / box.width, 0, 1) * state.duration;
      if (edge) setEdge(edge, t);
      else ui.video.currentTime = t;
    };
    ui.timeline.setPointerCapture(event.pointerId);
    ui.timeline.onpointermove = move;
    ui.timeline.onpointerup = ui.timeline.onpointercancel = () => { ui.timeline.onpointermove = null; };
    if (!edge) move(event);
  }

  function togglePlay() {
    const v = ui.video;
    if (!v.paused) return v.pause();
    if (v.currentTime < state.start || v.currentTime >= state.end - 0.05) v.currentTime = state.start;
    v.play().catch(() => showError('پخش ممکن نشد.'));
  }

  function tick() {
    if (ui.video.paused) return;
    if (ui.video.currentTime >= state.end) ui.video.pause();
    playhead();
    frameRequest = requestAnimationFrame(tick);
  }

  /* ---------- فشرده‌سازی و خروجی ---------- */
  function plan(index) {
    const p = PRESETS[index];
    const part = (state.end - state.start) / state.duration;
    const original = state.file.size * part;
    const r = cropRect() || { w: 1, h: 1 };
    const edited = state.crop !== 'none' || state.rotate || state.flipH || state.flipV
      || state.speed !== 1 || ui.textInput.value.trim()
      || Object.values(state.color).some((v) => v !== 100);
    const size = outputSize(p.short);
    const audio = ui.mute.checked ? 0 : 128000;
    let bitrate = 0;
    let estimate = original * (ui.mute.checked ? 0.95 : 1);
    if (index > 0 || edited) {
      const source = state.file.size * 8 / state.duration - 128000;
      bitrate = Math.round(clamp(source * r.w * r.h * p.factor, 250000, p.max));
      estimate = (bitrate + audio) * (state.end - state.start) / state.speed / 8;
    }
    const change = Math.round((1 - estimate / original) * 100);
    return { ...p, ...size, bitrate, estimate, change };
  }

  function renderPresets() {
    ui.presetList.replaceChildren(...PRESETS.map((_, i) => {
      const p = plan(i);
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'radio');
      button.setAttribute('aria-checked', i === preset);
      const percent = p.change > 0 ? `${fa(p.change)}٪ کم‌حجم‌تر`
        : p.change < 0 ? `${fa(-p.change)}٪ پرحجم‌تر` : 'بدون تغییر حجم';
      button.innerHTML = `<span><b>${p.name}</b><small>${p.note}</small></span>`
        + `<span><b>حدود ${mb(p.estimate)}</b><small>${percent}</small></span>`;
      button.onclick = () => { preset = i; renderPresets(); };
      return button;
    }));
  }

  function overlayImage(w, h) {
    if (!ui.textInput.value.trim()) return undefined;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.translate(w / 2, h / 2);
    drawText(ctx, w, h);
    return canvas.toDataURL('image/png').split(',')[1];
  }

  async function exportVideo() {
    ui.exportDialog.close();
    if (!native.isNative) return showError('ساخت خروجی فقط در برنامه‌ی اندروید در دسترس است.');
    ui.video.pause();
    const p = plan(preset);
    const c = state.color;
    const k = (c.contrast / 100);
    busy('در حال ساخت ویدیو…', true);
    try {
      const result = await native.exportVideo({
        path: state.file.path,
        startMs: Math.round(state.start * 1000),
        endMs: Math.round(state.end * 1000),
        crop: cropRect(),
        rotate: state.rotate,
        flipH: state.flipH,
        flipV: state.flipV,
        speed: state.speed,
        mute: ui.mute.checked,
        brightness: (c.brightness - 100) / 200,
        contrast: (k - 1) / (k + 1),
        saturation: c.saturation - 100,
        height: p.scaled ? p.h : 0,
        fps: p.fps,
        bitrate: p.bitrate,
        overlay: overlayImage(p.w, p.h)
      }, progress);
      outputUri = result.uri;
      busy('');
      ui.doneText.textContent = `در گالری ذخیره شد (${mb(result.size)})`;
      ui.doneDialog.showModal();
    } catch (error) {
      busy('');
      if (!/cancelled/.test(error.message)) showError(error.message);
    }
  }

  /* ---------- رویدادها ---------- */
  crop = window.NexusCrop(ui.cropBox, () => {
    const s = fitScale();
    return {
      rotate: state.rotate, scaleX: state.flipH ? -s : s, scaleY: state.flipV ? -s : s,
      width: ui.frame.offsetWidth, height: ui.frame.offsetHeight
    };
  });
  on(ui.cropBox, 'pointermove', () => requestAnimationFrame(renderText));
  on(ui.pickBtn, 'click', pick);
  on(ui.fileInput, 'change', () => {
    const file = ui.fileInput.files[0];
    ui.fileInput.value = '';
    if (file) open({ name: file.name, size: file.size, url: URL.createObjectURL(file) });
  });
  on(ui.closeBtn, 'click', close);
  on(ui.resetBtn, 'click', reset);
  on(ui.helpBtn, 'click', () => ui.helpDialog.showModal());
  on(ui.openExportBtn, 'click', () => { ui.video.pause(); renderPresets(); ui.exportDialog.showModal(); });
  on(ui.exportBtn, 'click', exportVideo);
  on(ui.cancelBtn, 'click', () => native.cancel());
  on(ui.shareBtn, 'click', () => native.share(outputUri).catch((e) => showError(e.message)));
  on(ui.closeErrorBtn, 'click', () => { ui.errorToast.hidden = true; });
  all('[data-tab]').forEach((b) => on(b, 'click', () => showTab(b.dataset.tab)));
  all('[data-crop]').forEach((b) => on(b, 'click', () => applyCrop(b.dataset.crop)));
  all('[data-turn]').forEach((b) => on(b, 'click', () => {
    state.rotate = (state.rotate + Number(b.dataset.turn) + 360) % 360;
    if (state.crop.includes(':')) applyCrop(state.crop);
    else sync();
  }));
  all('[data-flip]').forEach((b) => on(b, 'click', () => {
    const key = b.dataset.flip === 'h' ? 'flipH' : 'flipV';
    state[key] = !state[key];
    sync();
  }));
  all('[data-speed]').forEach((b) => on(b, 'click', () => { state.speed = Number(b.dataset.speed); sync(); }));
  all('[data-textpos]').forEach((b) => on(b, 'click', () => { state.textPos = b.dataset.textpos; sync(); }));
  all('[data-color]').forEach((i) => on(i, 'input', () => { state.color[i.dataset.color] = Number(i.value); sync(); }));
  on(ui.mute, 'change', sync);
  [ui.textInput, ui.textColor, ui.textSize].forEach((i) => on(i, 'input', renderText));
  on(ui.timeline, 'pointerdown', drag);
  on(ui.setStartBtn, 'click', () => setEdge('start', ui.video.currentTime));
  on(ui.setEndBtn, 'click', () => setEdge('end', ui.video.currentTime));
  on(ui.playBtn, 'click', togglePlay);
  on(ui.video, 'click', togglePlay);
  on(ui.video, 'timeupdate', playhead);
  on(ui.video, 'play', () => {
    ui.playIcon.setAttribute('href', '#i-pause');
    cancelAnimationFrame(frameRequest);
    tick();
  });
  on(ui.video, 'pause', () => ui.playIcon.setAttribute('href', '#i-play'));
  new ResizeObserver(() => { if (state.file) layout(); }).observe(ui.stage);
  native.ready();
})();
