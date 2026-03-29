// Mock HTMLCanvasElement.prototype.getContext for jsdom
// Cache context per element so putImageData/getImageData share state.
const contextCache = new WeakMap();

HTMLCanvasElement.prototype.getContext = function (contextId) {
  if (contextId !== '2d') return null;
  if (contextCache.has(this)) return contextCache.get(this);

  const imageStore = {};
  const ctx = {
    putImageData(imageData, x, y) {
      imageStore[`${x},${y}`] = imageData;
    },
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      const stored = imageStore[`${x},${y}`];
      if (stored) data.set(stored.data.slice(0, w * h * 4));
      return { data, width: w, height: h };
    },
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
    },
  };
  contextCache.set(this, ctx);
  return ctx;
};
