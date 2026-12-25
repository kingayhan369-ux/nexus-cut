/* برش آزاد: مختصات نسبت به ویدیوی اصلی و بین ۰ تا ۱ است.
   getTransform => { rotate, scaleX, scaleY, width, height } */
(() => {
  'use strict';
  const MIN = 0.1;
  const clamp = (n, a, b) => Math.min(Math.max(n, a), b);

  window.NexusCrop = (box, getTransform) => {
    let rect = { x: 0, y: 0, w: 1, h: 1 };
    let ratio = null; // عرض به ارتفاع در فضای ۰ تا ۱

    const draw = () => Object.assign(box.style, {
      left: `${rect.x * 100}%`, top: `${rect.y * 100}%`,
      width: `${rect.w * 100}%`, height: `${rect.h * 100}%`
    });

    // تبدیل جابه‌جایی انگشت به مختصات ویدیوی چرخیده یا قرینه
    function toLocal(dx, dy, t) {
      const a = t.rotate * Math.PI / 180;
      const u = dx / t.scaleX;
      const v = dy / t.scaleY;
      return [(u * Math.cos(a) + v * Math.sin(a)) / t.width,
        (v * Math.cos(a) - u * Math.sin(a)) / t.height];
    }

    function resize(s, handle, dx, dy) {
      const west = handle.includes('w');
      const north = handle.includes('n');
      let left = s.x, top = s.y, right = s.x + s.w, bottom = s.y + s.h;
      if (west) left = clamp(left + dx, 0, right - MIN);
      if (handle.includes('e')) right = clamp(right + dx, left + MIN, 1);
      if (north) top = clamp(top + dy, 0, bottom - MIN);
      if (handle.includes('s')) bottom = clamp(bottom + dy, top + MIN, 1);
      let w = right - left;
      let h = bottom - top;
      if (ratio) {
        if (handle === 'n' || handle === 's') w = h * ratio;
        else h = w / ratio;
        const ax = west ? right : left;
        const ay = north ? bottom : top;
        const k = Math.min(1, (west ? ax : 1 - ax) / w, (north ? ay : 1 - ay) / h);
        w *= k;
        h *= k;
        left = west ? ax - w : ax;
        top = north ? ay - h : ay;
      }
      return { x: left, y: top, w, h };
    }

    box.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      const handle = event.target.dataset.handle;
      const start = { ...rect };
      const transform = getTransform();
      box.setPointerCapture(event.pointerId);
      box.onpointermove = (e) => {
        const [dx, dy] = toLocal(e.clientX - event.clientX, e.clientY - event.clientY, transform);
        rect = handle ? resize(start, handle, dx, dy)
          : { ...start, x: clamp(start.x + dx, 0, 1 - start.w), y: clamp(start.y + dy, 0, 1 - start.h) };
        draw();
      };
      box.onpointerup = box.onpointercancel = () => { box.onpointermove = null; };
    });

    return {
      get: () => ({ ...rect }),
      setRatio(value) {
        ratio = value;
        if (!value) rect = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
        else {
          const w = Math.min(1, value);
          const h = Math.min(1, 1 / value);
          rect = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
        }
        draw();
      }
    };
  };
})();
