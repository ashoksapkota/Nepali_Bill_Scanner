/**
 * 100% Offline On-Device OCR Engine using Tesseract.js v5 (WASM).
 *
 * Performance & Memory Design:
 * - Keeps ONE warm Tesseract.js Worker alive in memory (initialized lazily once,
 *   reused across all scans for ~1–1.5s latency per bill).
 * - Pre-processes an offscreen canvas with luminance grayscale, 2nd–98th percentile
 *   contrast normalization, and O(1) integral-image Bradley–Roth adaptive thresholding
 *   (crisp black text on white) for thermal POS, dot-matrix, and colored invoices.
 * - Immediately zeroes canvas dimensions and nulls all typed arrays / image references
 *   in `finally` so scanning thousands of bills never leaks RAM.
 */

let warmWorker = null;
let workerInitPromise = null;
let activeProgressCallback = null;

function resolveLocalAssetUrl(relativePath) {
  if (typeof window !== 'undefined' && window.location && window.location.href) {
    return new URL(relativePath, window.location.href).href;
  }
  return relativePath;
}

function getTesseractGlobal() {
  const lib = typeof window !== 'undefined' ? window.Tesseract : globalThis.Tesseract;
  if (!lib || typeof lib.createWorker !== 'function') {
    throw new Error('Offline OCR engine (Tesseract.js) is still loading. Please try again.');
  }
  return lib;
}

export function isWorkerWarm() {
  return Boolean(warmWorker);
}

/**
 * Returns the single warm Tesseract.js v5 worker, initializing it on first call.
 */
async function getWarmWorker(onProgress) {
  activeProgressCallback = typeof onProgress === 'function' ? onProgress : null;
  if (warmWorker) {
    return warmWorker;
  }
  if (workerInitPromise) {
    return workerInitPromise;
  }

  const Tesseract = getTesseractGlobal();
  const workerPath = resolveLocalAssetUrl('./vendor/tesseract/worker.min.js');
  const corePath = resolveLocalAssetUrl('./vendor/tesseract/core/');
  const langPath = resolveLocalAssetUrl('./vendor/tesseract/tessdata/');

  workerInitPromise = (async () => {
    // OEM 1 = LSTM_ONLY (uses fast LSTM WASM core + tessdata_fast eng.traineddata.gz)
    const worker = await Tesseract.createWorker('eng', 1, {
      workerPath,
      corePath,
      langPath,
      workerBlobURL: false,
      gzip: true,
      logger: (msg) => {
        if (activeProgressCallback && msg) {
          activeProgressCallback(msg);
        }
      },
    });

    await worker.setParameters({
      preserve_interword_spaces: '1',
      tessedit_pageseg_mode: '6',
    });

    warmWorker = worker;
    return worker;
  })().catch((err) => {
    workerInitPromise = null;
    warmWorker = null;
    throw err;
  });

  return workerInitPromise;
}

/**
 * Optional non-blocking warm-up so the first offline scan is near-instant.
 */
export function warmupOfflineOcr() {
  return getWarmWorker(null).catch(() => null);
}

/**
 * Terminates the warm worker cleanly (primarily for testing / explicit teardown).
 */
export async function terminateOfflineOcr() {
  const w = warmWorker;
  warmWorker = null;
  workerInitPromise = null;
  activeProgressCallback = null;
  if (w && typeof w.terminate === 'function') {
    await w.terminate().catch(() => {});
  }
}

/**
 * Pre-processes a video/canvas/image element onto a freshly allocated offscreen canvas:
 * 1. Resize (cap longest edge at 1600px; gently upscale tiny images < 900px up to 1200px)
 * 2. Grayscale luminance
 * 3. Percentile contrast normalization (2nd–98th percentile stretch)
 * 4. Integral-image Bradley–Roth adaptive thresholding (crisp black text on white)
 *
 * Caller MUST dispose the returned canvas (width=0, height=0) in `finally`.
 */
export function buildPreprocessedCanvas(source, srcW, srcH) {
  if (!source || !srcW || !srcH) {
    throw new Error('Image source is not ready for offline OCR.');
  }

  const longest = Math.max(srcW, srcH);
  let targetW = srcW;
  let targetH = srcH;
  const MAX_OCR_EDGE = 1600;
  const MIN_OCR_EDGE = 900;

  if (longest > MAX_OCR_EDGE) {
    const scale = MAX_OCR_EDGE / longest;
    targetW = Math.max(1, Math.round(srcW * scale));
    targetH = Math.max(1, Math.round(srcH * scale));
  } else if (longest < MIN_OCR_EDGE) {
    const scale = Math.min(2, 1200 / longest);
    targetW = Math.max(1, Math.round(srcW * scale));
    targetH = Math.max(1, Math.round(srcH * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true, alpha: false });
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    throw new Error('Could not initialize 2D canvas for offline OCR preprocessing.');
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(source, 0, 0, targetW, targetH);

  let imageData = ctx.getImageData(0, 0, targetW, targetH);
  const pixels = imageData.data;
  const totalPixels = targetW * targetH;

  let gray = new Uint8Array(totalPixels);
  let hist = new Uint32Array(256);

  // Pass 1: Grayscale luminance + histogram
  for (let i = 0, p = 0; i < totalPixels; i += 1, p += 4) {
    const lum = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8;
    gray[i] = lum;
    hist[lum] += 1;
  }

  // Compute 2nd and 98th percentile for robust contrast stretching
  const loTarget = Math.floor(totalPixels * 0.02);
  const hiTarget = Math.floor(totalPixels * 0.98);
  let acc = 0;
  let minVal = 0;
  let maxVal = 255;
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v];
    if (acc >= loTarget) {
      minVal = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v += 1) {
    acc += hist[v];
    if (acc >= hiTarget) {
      maxVal = v;
      break;
    }
  }

  const range = Math.max(1, maxVal - minVal);
  const invRange = 255 / range;

  // Pass 2: Contrast normalization + 1-pass summed-area table (integral image)
  let integral = new Uint32Array((targetW + 1) * (targetH + 1));
  const stride = targetW + 1;

  for (let y = 0; y < targetH; y += 1) {
    let rowSum = 0;
    const rowOff = y * targetW;
    const intRowOff = (y + 1) * stride;
    const prevIntRowOff = y * stride;
    for (let x = 0; x < targetW; x += 1) {
      let norm = Math.round((gray[rowOff + x] - minVal) * invRange);
      if (norm < 0) norm = 0;
      else if (norm > 255) norm = 255;
      gray[rowOff + x] = norm;
      rowSum += norm;
      integral[intRowOff + x + 1] = integral[prevIntRowOff + x + 1] + rowSum;
    }
  }

  // Pass 3: Bradley–Roth adaptive thresholding (crisp black text on white)
  const radius = Math.max(10, Math.min(36, Math.round(Math.min(targetW, targetH) / 36)));
  const thresholdRatio = 0.87;

  for (let y = 0; y < targetH; y += 1) {
    const y1 = Math.max(0, y - radius);
    const y2 = Math.min(targetH - 1, y + radius);
    const r1 = y1 * stride;
    const r2 = (y2 + 1) * stride;
    const rowOff = y * targetW;

    for (let x = 0; x < targetW; x += 1) {
      const x1 = Math.max(0, x - radius);
      const x2 = Math.min(targetW - 1, x + radius);
      const area = (x2 - x1 + 1) * (y2 - y1 + 1);
      const sum =
        integral[r2 + x2 + 1] -
        integral[r1 + x2 + 1] -
        integral[r2 + x1] +
        integral[r1 + x1];

      const val = gray[rowOff + x];
      const out = val * area < sum * thresholdRatio && val < 215 ? 0 : 255;
      const p = (rowOff + x) * 4;
      pixels[p] = out;
      pixels[p + 1] = out;
      pixels[p + 2] = out;
      pixels[p + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);

  // Release temporary buffers immediately
  gray = null;
  hist = null;
  integral = null;
  imageData = null;

  return { canvas, ctx, width: targetW, height: targetH };
}

function disposeCanvas(canvas, ctx) {
  if (ctx && canvas) {
    try {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    } catch {
      // ignore
    }
  }
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Runs offline on-device OCR on a video frame, canvas, or image element.
 */
export async function recognizeSource(source, { onProgress } = {}) {
  const srcW = source.videoWidth || source.naturalWidth || source.width || 0;
  const srcH = source.videoHeight || source.naturalHeight || source.height || 0;

  const started = performance.now();
  let prepared = null;
  try {
    prepared = buildPreprocessedCanvas(source, srcW, srcH);
    const worker = await getWarmWorker(onProgress);
    const result = await worker.recognize(prepared.canvas);
    const text = result && result.data && typeof result.data.text === 'string' ? result.data.text : '';
    const confidence =
      result && result.data && typeof result.data.confidence === 'number'
        ? Math.round(result.data.confidence)
        : 0;

    return {
      text,
      confidence,
      durationMs: Math.round(performance.now() - started),
    };
  } finally {
    activeProgressCallback = null;
    if (prepared) {
      disposeCanvas(prepared.canvas, prepared.ctx);
      prepared.canvas = null;
      prepared.ctx = null;
      prepared = null;
    }
  }
}

/**
 * Convenience alias for canvas/video elements.
 */
export function recognizeCanvas(canvasEl, options = {}) {
  return recognizeSource(canvasEl, options);
}

/**
 * Runs offline on-device OCR on a compressed base64 JPEG string (without data URI prefix).
 * Clears decoded Image and preprocessed canvas immediately in `finally`.
 */
export async function recognizeBase64Jpeg(base64Jpeg, { onProgress } = {}) {
  if (!base64Jpeg) {
    throw new Error('Empty image buffer passed to offline OCR.');
  }

  let img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Failed to decode JPEG for offline OCR.'));
      img.src = base64Jpeg.startsWith('data:')
        ? base64Jpeg
        : `data:image/jpeg;base64,${base64Jpeg}`;
    });
    return await recognizeSource(img, { onProgress });
  } finally {
    if (img) {
      img.src = '';
    }
    img = null;
  }
}
