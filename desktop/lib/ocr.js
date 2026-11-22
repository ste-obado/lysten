// Local OCR (Tesseract.js): reading plain-text screenshots costs nothing and sends no image to the server.
const path = require('path');
const { app } = require('electron');
let worker = null;
let loading = null;

function get(langs) {
  if (worker) return Promise.resolve(worker);
  if (!loading) {
    const { createWorker } = require('tesseract.js');
    loading = createWorker(langs || 'eng', 1, { cachePath: path.join(app.getPath('userData'), 'tessdata') })
      .then((w) => { worker = w; return w; })
      .catch((e) => { loading = null; throw e; });
  }
  return loading;
}
const warm = (langs) => { get(langs).catch(() => {}); };

async function recognize(png, langs) {
  const w = await get(langs);
  const { data } = await w.recognize(png);
  return { text: (data.text || '').trim(), confidence: Math.round(data.confidence || 0) };
}
async function dispose() { if (worker) { await worker.terminate(); worker = null; } }

module.exports = { warm, recognize, dispose };
