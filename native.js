/* پل بین رابط کاربری و موتور بومی اندروید */
(() => {
  'use strict';
  const cap = () => window.Capacitor;
  const plugins = () => cap()?.Plugins || {};
  const isNative = Boolean(cap()?.isNativePlatform?.());

  // ویدیو کپی یا در حافظه خوانده نمی‌شود، پس ورود آن فوری است
  async function pickVideo() {
    try {
      const { files } = await plugins().FilePicker.pickVideos({ limit: 1 });
      const file = files[0];
      return file ? { ...file, url: cap().convertFileSrc(file.path) } : null;
    } catch (error) {
      if (/cancel/i.test(error.message)) return null;
      throw error;
    }
  }

  // خروجی سخت‌افزاری؛ مستقیم در گالری ذخیره می‌شود => { uri, size }
  async function exportVideo(options, onProgress) {
    const listener = await plugins().Editor.addListener('progress',
      ({ value }) => onProgress(value / 100));
    try {
      return await plugins().Editor.export(options);
    } finally {
      listener.remove();
    }
  }

  const cancel = () => plugins().Editor.cancel();
  const share = (uri) => plugins().Editor.share({ uri });

  let shown = false;
  async function ready() {
    if (shown) return;
    shown = true;
    await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
    requestAnimationFrame(() => requestAnimationFrame(() => plugins().SplashScreen?.hide()));
  }
  setTimeout(ready, 2500);

  window.NexusNative = Object.freeze({ isNative, pickVideo, exportVideo, cancel, share, ready });
})();
