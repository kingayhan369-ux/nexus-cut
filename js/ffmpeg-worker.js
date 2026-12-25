/* ==========================================================
   Nexus Cut — مدیریت ffmpeg.wasm
   پردازش سنگین داخل Web Worker خود ffmpeg انجام می‌شود
   و رابط کاربری قفل نمی‌شود.
   ========================================================== */
(() => {
  'use strict';

  const CORE_BASE = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd';
  const CORE_BYTES = 33 * 1024 * 1024;   // حجم تقریبی برای نمایش پیشرفت
  const MIME = { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska' };

  let ffmpeg = null;
  let coreURLs = null;
  let controller = null;
  let cancelled = false;
  let logs = [];

  function throwIfCancelled() {
    if (cancelled) throw new Error('cancelled');
  }

  function dispose() {
    try { ffmpeg?.terminate(); } catch { /* قبلاً متوقف شده */ }
    ffmpeg = null;
  }

  // دریافت فایل از CDN و تبدیل آن به آدرس محلی (blob)
  async function fetchBlobURL(url, type, onBytes) {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const reader = response.body.getReader();
    const parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      onBytes(value.length);
    }
    return URL.createObjectURL(new Blob(parts, { type }));
  }

  /* مرورگر اجازه‌ی ساخت Worker مستقیم از دامنه‌ی دیگر را نمی‌دهد.
     یک Worker محلی می‌سازیم که اسکریپت CDN را import می‌کند. */
  function startEngine(instance) {
    const NativeWorker = window.Worker;
    let fail;
    const workerError = new Promise((_, reject) => { fail = reject; });

    window.Worker = function ShimWorker(url, options) {
      const code = `importScripts(${JSON.stringify(String(url))});`;
      const shim = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const worker = new NativeWorker(shim, options);
      worker.addEventListener('error', () => fail(new Error('worker failed')));
      return worker;
    };

    try {
      // Worker همین‌جا و بلافاصله ساخته می‌شود
      return Promise.race([instance.load(coreURLs), workerError]);
    } finally {
      window.Worker = NativeWorker;
    }
  }

  async function load(onStatus, onProgress) {
    if (ffmpeg?.loaded) return ffmpeg;
    try {
      if (!window.FFmpegWASM) throw new Error('ffmpeg.js missing');

      if (!coreURLs) {
        onStatus('در حال دریافت موتور پردازش…');
        let received = 0;
        const count = (bytes) => {
          received += bytes;
          onProgress(Math.min(received / CORE_BYTES, 0.99));
        };
        coreURLs = {
          coreURL: await fetchBlobURL(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript', count),
          wasmURL: await fetchBlobURL(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm', count)
        };
      }
      throwIfCancelled();

      onStatus('در حال راه‌اندازی موتور…');
      ffmpeg = new window.FFmpegWASM.FFmpeg();
      ffmpeg.on('log', ({ message }) => {
        logs.push(message);
        if (logs.length > 30) logs.shift();
      });
      await startEngine(ffmpeg);
      return ffmpeg;
    } catch (error) {
      dispose();
      if (!cancelled) error.code = 'LOAD';
      throw error;
    }
  }

  // ترتیب: چرخش، سپس قرینه، سپس کراپ (مطابق پیش‌نمایش)
  function buildFilters({ rotate, flipH, flipV, crop }) {
    const filters = [];
    if (rotate === 90) filters.push('transpose=1');
    if (rotate === 180) filters.push('hflip', 'vflip');
    if (rotate === 270) filters.push('transpose=2');
    if (flipH) filters.push('hflip');
    if (flipV) filters.push('vflip');
    if (crop) filters.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
    // H.264 به ابعاد زوج نیاز دارد
    if (filters.length) filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    return filters;
  }

  // هر «تلاش» یک تنظیم خروجی است؛ اگر اولی شکست خورد، بعدی امتحان می‌شود
  function buildAttempts(filters, inputExt) {
    if (!filters.length) {
      // برش سریع: بدون انکود مجدد
      let primary = 'mp4';
      if (inputExt === 'webm') primary = 'webm';
      if (inputExt === 'mkv' || inputExt === 'avi') primary = 'mkv';
      return [...new Set([primary, 'mkv'])].map((ext) => ({
        ext,
        args: ['-c', 'copy', '-avoid_negative_ts', 'make_zero',
          ...(ext === 'mp4' ? ['-movflags', '+faststart'] : [])]
      }));
    }
    // انکود مجدد: اول صدای اصلی، در صورت ناسازگاری AAC
    return ['copy', 'aac'].map((audio) => ({
      ext: 'mp4',
      args: ['-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'ultrafast',
        '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', audio, '-movflags', '+faststart']
    }));
  }

  async function run(options) {
    const { file, start, end, duration, onStatus, onProgress } = options;
    cancelled = false;
    controller = new AbortController();

    const engine = await load(onStatus, onProgress);
    throwIfCancelled();
    logs = [];
    onProgress(0);

    const inputExt = (file.name.match(/\.(\w+)$/)?.[1] || 'mp4').toLowerCase();
    const filters = buildFilters(options);
    const trimmed = start > 0.01 || end < duration - 0.05;
    const cut = trimmed ? ['-ss', start.toFixed(3), '-to', end.toFixed(3)] : [];

    // time بر حسب میکروثانیه است
    const onTime = ({ time }) =>
      onProgress(Math.min(Math.max(time / 1e6 / (end - start), 0), 0.99));
    engine.on('progress', onTime);
    onStatus(filters.length ? 'در حال پردازش تصویر…' : 'در حال برش سریع…');

    try {
      // WORKERFS: ویدیو بدون کپی شدن در حافظه خوانده می‌شود
      await engine.createDir('/input');
      await engine.mount('WORKERFS',
        { blobs: [{ name: `source.${inputExt}`, data: file }] }, '/input');

      for (const { ext, args } of buildAttempts(filters, inputExt)) {
        throwIfCancelled();
        const output = `output.${ext}`;
        const code = await engine.exec([
          ...cut, '-i', `/input/source.${inputExt}`,
          '-map', '0:v:0', '-map', '0:a?', ...args, output
        ]);
        if (code === 0) {
          const data = await engine.readFile(output);
          await engine.deleteFile(output);
          if (data.length) return { blob: new Blob([data], { type: MIME[ext] }), ext };
        } else {
          await engine.deleteFile(output).catch(() => {});
        }
      }
      throw new Error(logs.join('\n'));
    } catch (error) {
      dispose();  // موتورِ خطادیده دوباره استفاده نمی‌شود
      throw error;
    } finally {
      engine.off('progress', onTime);
      if (ffmpeg === engine) {
        await engine.unmount('/input').catch(() => {});
        await engine.deleteDir('/input').catch(() => {});
      }
    }
  }

  function cancel() {
    cancelled = true;
    controller?.abort();
    dispose();
  }

  window.NexusFFmpeg = Object.freeze({ run, cancel });
})();
