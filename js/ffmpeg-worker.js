/* ==========================================================
   Nexus Cut — مدیریت ffmpeg.wasm (نسخه ۱٫۱)
   - در APK موتور از پوشه‌ی vendor خوانده می‌شود (بدون اینترنت)
   - در وب اگر vendor نباشد از CDN دریافت می‌شود
   - probe: خواندن مشخصات ویدیوهایی که مرورگر پخش نمی‌کند
   ========================================================== */
(() => {
  'use strict';

  const SOURCES = [
    new URL('vendor', document.baseURI).href,
    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd'
  ];
  const CORE_BYTES = 33 * 1024 * 1024;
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

  /* ---------- بارگذاری موتور ---------- */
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

  // اول فایل داخلی برنامه، سپس CDN
  async function fetchCore(onProgress) {
    let lastError;
    for (const base of SOURCES) {
      let received = 0;
      const count = (bytes) => {
        received += bytes;
        onProgress(Math.min(received / CORE_BYTES, 0.99));
      };
      try {
        return {
          coreURL: await fetchBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript', count),
          wasmURL: await fetchBlobURL(`${base}/ffmpeg-core.wasm`, 'application/wasm', count)
        };
      } catch (error) {
        throwIfCancelled();
        lastError = error;
      }
    }
    throw lastError;
  }

  // Worker از دامنه‌ی دیگر مجاز نیست؛ یک Worker محلی اسکریپت را import می‌کند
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
        onStatus('در حال آماده‌سازی موتور پردازش…');
        coreURLs = await fetchCore(onProgress);
      }
      throwIfCancelled();
      onStatus('در حال راه‌اندازی موتور…');
      ffmpeg = new window.FFmpegWASM.FFmpeg();
      ffmpeg.on('log', ({ message }) => {
        logs.push(message);
        if (logs.length > 200) logs.shift();
      });
      await startEngine(ffmpeg);
      return ffmpeg;
    } catch (error) {
      dispose();
      if (!cancelled) error.code = 'LOAD';
      throw error;
    }
  }

  /* ---------- اجرای یک کار روی فایل ورودی ---------- */
  async function withInput({ file, onStatus, onProgress }, task) {
    cancelled = false;
    controller = new AbortController();
    const engine = await load(onStatus, onProgress);
    throwIfCancelled();
    logs = [];

    const inputExt = (file.name.match(/\.(\w+)$/)?.[1] || 'mp4').toLowerCase();
    const name = `source.${inputExt}`;
    try {
      // WORKERFS: ویدیو بدون کپی شدن در حافظه خوانده می‌شود
      await engine.createDir('/input');
      await engine.mount('WORKERFS', { blobs: [{ name, data: file }] }, '/input');
      return await task(engine, `/input/${name}`, inputExt);
    } catch (error) {
      dispose();
      throw error;
    } finally {
      if (ffmpeg === engine) {
        await engine.unmount('/input').catch(() => {});
        await engine.deleteDir('/input').catch(() => {});
      }
    }
  }

  // ffmpeg -i مشخصات را در لاگ می‌نویسد
  function probe(options) {
    return withInput(options, async (engine, input) => {
      options.onStatus('در حال خواندن مشخصات ویدیو…');
      await engine.exec(['-hide_banner', '-i', input]);
      const text = logs.join('\n');
      const time = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      const size = text.match(/Video:.*?,\s(\d{2,5})x(\d{2,5})/);
      if (!size) throw new Error('هیچ جریان تصویری در فایل پیدا نشد.');
      if (!time) throw new Error('مدت ویدیو مشخص نیست.');

      let width = Number(size[1]);
      let height = Number(size[2]);
      const rotation = text.match(/(?:rotate\s*:|rotation of)\s*(-?\d+)/);
      if (rotation && Math.abs(Number(rotation[1])) % 180 === 90) {
        [width, height] = [height, width];
      }
      const duration = time[1] * 3600 + time[2] * 60 + Number(time[3]);
      return { duration, width, height };
    });
  }

  /* ---------- ساخت خروجی ---------- */
  function buildFilters({ rotate, flipH, flipV, crop }) {
    const filters = [];
    if (rotate === 90) filters.push('transpose=1');
    if (rotate === 180) filters.push('hflip', 'vflip');
    if (rotate === 270) filters.push('transpose=2');
    if (flipH) filters.push('hflip');
    if (flipV) filters.push('vflip');
    if (crop) filters.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
    if (filters.length) filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
    return filters;
  }

  function buildAttempts(filters, inputExt) {
    const faststart = ['-movflags', '+faststart'];
    if (!filters.length) {
      let primary = 'mp4';
      if (inputExt === 'webm') primary = 'webm';
      if (inputExt === 'mkv' || inputExt === 'avi') primary = 'mkv';
      return [...new Set([primary, 'mkv'])].map((ext) => ({
        ext,
        args: ['-c', 'copy', '-avoid_negative_ts', 'make_zero',
          ...(ext === 'mp4' ? faststart : [])]
      }));
    }
    return ['copy', 'aac'].map((audio) => ({
      ext: 'mp4',
      args: ['-vf', filters.join(','), '-c:v', 'libx264', '-preset', 'ultrafast',
        '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', audio, ...faststart]
    }));
  }

  function run(options) {
    const { start, end, duration, onStatus, onProgress } = options;
    return withInput(options, async (engine, input, inputExt) => {
      const filters = buildFilters(options);
      const trimmed = start > 0.01 || end < duration - 0.05;
      const cut = trimmed ? ['-ss', start.toFixed(3), '-to', end.toFixed(3)] : [];
      const onTime = ({ time }) =>
        onProgress(Math.min(Math.max(time / 1e6 / (end - start), 0), 0.99));

      onProgress(0);
      onStatus(filters.length ? 'در حال پردازش تصویر…' : 'در حال برش سریع…');
      engine.on('progress', onTime);
      try {
        for (const { ext, args } of buildAttempts(filters, inputExt)) {
          throwIfCancelled();
          const output = `output.${ext}`;
          const code = await engine.exec(
            [...cut, '-i', input, '-map', '0:v:0', '-map', '0:a?', ...args, output]);
          if (code === 0) {
            const data = await engine.readFile(output);
            await engine.deleteFile(output);
            if (data.length) return { blob: new Blob([data], { type: MIME[ext] }), ext };
          } else {
            await engine.deleteFile(output).catch(() => {});
          }
        }
        // مهم‌ترین خط لاگ در انتها قرار می‌گیرد تا به کاربر نشان داده شود
        const reason = [...logs].reverse()
          .find((line) => /error|invalid|memory|unsupported/i.test(line)) || 'خروجی خالی بود';
        throw new Error([...logs.slice(-8), reason].join('\n'));
      } finally {
        engine.off('progress', onTime);
      }
    });
  }

  function cancel() {
    cancelled = true;
    controller?.abort();
    dispose();
  }

  window.NexusFFmpeg = Object.freeze({ probe, run, cancel });
})();
