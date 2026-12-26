import { IMAGE_CONFIG } from './config.js';

let ctxFilterSupported = null;

/**
 * Feature-detects CanvasRenderingContext2D.filter by actually drawing a pixel
 * (Safari WebKit historically accepts the property string without applying it).
 */
function supportsCanvasFilter() {
  if (ctxFilterSupported !== null) {
    return ctxFilterSupported;
  }
  let testCanvas = null;
  let testCtx = null;
  try {
    testCanvas = document.createElement('canvas');
    testCanvas.width = 1;
    testCanvas.height = 1;
    testCtx = testCanvas.getContext('2d', { willReadFrequently: true });
    if (!testCtx || typeof testCtx.filter !== 'string') {
      ctxFilterSupported = false;
      return false;
    }
    testCtx.filter = 'grayscale(100%) contrast(130%)';
    testCtx.fillStyle = '#ff0000';
    testCtx.fillRect(0, 0, 1, 1);
    const px = testCtx.getImageData(0, 0, 1, 1).data;
    // If grayscale(100%) actually ran, R == G == B (not pure red)
    ctxFilterSupported = Math.abs(px[0] - px[1]) <= 2 && Math.abs(px[1] - px[2]) <= 2;
    return ctxFilterSupported;
  } catch {
    ctxFilterSupported = false;
    return false;
  } finally {
    if (testCtx && testCanvas) {
      testCtx.clearRect(0, 0, testCanvas.width, testCanvas.height);
    }
    if (testCanvas) {
      testCanvas.width = 0;
      testCanvas.height = 0;
    }
    testCtx = null;
    testCanvas = null;
  }
}

/**
 * Manual grayscale + contrast boost fallback for browsers without working ctx.filter.
 */
function applyGrayscaleContrastInPlace(ctx, width, height, contrastFactor) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    let adjusted = (gray - 128) * contrastFactor + 128;
    if (adjusted < 0) adjusted = 0;
    else if (adjusted > 255) adjusted = 255;
    data[i] = adjusted;
    data[i + 1] = adjusted;
    data[i + 2] = adjusted;
  }
  ctx.putImageData(imageData, 0, 0);
}

/**
 * Shared RAM-only compression pipeline:
 * - Caps longest edge at 1280px preserving aspect ratio
 * - Applies grayscale(100%) contrast(130%) to sharpen faded carbon-copy ink
 * - Encodes to JPEG at quality 0.72
 * - Explicitly zeroes canvas dimensions and clears references in finally
 */
function compressSourceElement(source, srcWidth, srcHeight) {
  if (!source || !srcWidth || !srcHeight) {
    throw new Error('Camera frame not ready yet. Please try again.');
  }

  const maxEdge = IMAGE_CONFIG.MAX_EDGE;
  let targetW = srcWidth;
  let targetH = srcHeight;
  const longest = Math.max(srcWidth, srcHeight);
  if (longest > maxEdge) {
    const scale = maxEdge / longest;
    targetW = Math.max(1, Math.round(srcWidth * scale));
    targetH = Math.max(1, Math.round(srcHeight * scale));
  }

  let canvas = null;
  let ctx = null;
  let dataUrl = null;
  let base64 = null;

  try {
    canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;

    const useNativeFilter = supportsCanvasFilter();
    ctx = canvas.getContext('2d', {
      alpha: false,
      willReadFrequently: !useNativeFilter,
    });
    if (!ctx) {
      throw new Error('Unable to acquire 2D canvas context for image compression.');
    }

    // Fill white background before draw for safety against transparent frames
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);

    if (useNativeFilter) {
      ctx.filter = `grayscale(100%) contrast(${Math.round(IMAGE_CONFIG.CONTRAST_FACTOR * 100)}%)`;
      ctx.drawImage(source, 0, 0, targetW, targetH);
      ctx.filter = 'none';
    } else {
      ctx.drawImage(source, 0, 0, targetW, targetH);
      applyGrayscaleContrastInPlace(ctx, targetW, targetH, IMAGE_CONFIG.CONTRAST_FACTOR);
    }

    dataUrl = canvas.toDataURL('image/jpeg', IMAGE_CONFIG.JPEG_QUALITY);
    const commaIdx = dataUrl.indexOf(',');
    base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    const approxBytes = Math.floor((base64.length * 3) / 4);
    const sizeKb = Math.round((approxBytes / 1024) * 10) / 10;

    return {
      base64,
      sizeKb,
      width: targetW,
      height: targetH,
      usedNativeFilter: useNativeFilter,
    };
  } finally {
    dataUrl = null;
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
    ctx = null;
    canvas = null;
  }
}

/**
 * Captures the current live video frame into a compressed RAM-only JPEG payload.
 * Caller MUST set `result.base64 = null` immediately after API response or queue write.
 */
export function captureCompressedFrame(videoEl) {
  if (!videoEl || videoEl.readyState < 2) {
    throw new Error('Camera stream is warming up. Please wait a moment and tap again.');
  }
  return compressSourceElement(videoEl, videoEl.videoWidth, videoEl.videoHeight);
}

/**
 * Compresses an arbitrary HTMLCanvasElement using the exact production pipeline.
 * Exposed for automated verification and diagnostics.
 */
export function compressCanvasForTest(sourceCanvas) {
  if (!sourceCanvas) {
    throw new Error('Source canvas is required.');
  }
  return compressSourceElement(sourceCanvas, sourceCanvas.width, sourceCanvas.height);
}

/**
 * Decodes a local image File and compresses it through the exact same RAM-only
 * pipeline (1280px max edge, grayscale + contrast 1.3, JPEG 0.72).
 * Releases decoded ImageBitmap / data URL immediately in finally.
 */
export async function compressImageFile(file) {
  if (!file) {
    throw new Error('No image file selected.');
  }
  if (file.type && !file.type.startsWith('image/')) {
    throw new Error('Please choose a valid image file (JPEG, PNG, WebP).');
  }

  // Fast path: createImageBitmap (zero DOM image element overhead)
  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file);
      return compressSourceElement(bitmap, bitmap.width, bitmap.height);
    } catch {
      // Fall through to FileReader + HTMLImageElement for unsupported formats/older browsers
    } finally {
      if (bitmap && typeof bitmap.close === 'function') {
        try {
          bitmap.close();
        } catch {
          // ignore
        }
      }
      bitmap = null;
    }
  }

  // Fallback path: FileReader + HTMLImageElement
  let dataUrl = null;
  let img = null;
  try {
    dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to read image file.'));
      reader.readAsDataURL(file);
    });

    img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('Unable to decode image file.'));
      img.src = dataUrl;
    });

    return compressSourceElement(
      img,
      img.naturalWidth || img.width,
      img.naturalHeight || img.height
    );
  } finally {
    if (img) {
      img.src = '';
    }
    img = null;
    dataUrl = null;
  }
}
