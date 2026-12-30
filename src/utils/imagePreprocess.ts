/**
 * Client-side non-destructive image preprocessor for floor plan analysis.
 * Keeps the original file untouched for archival preview while producing a
 * crisp, high-legibility image for Gemini Vision encoding and inference.
 */

export interface PreprocessedAnalysisImage {
  analysisBase64: string;
  analysisMimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  widthPx: number;
  heightPx: number;
  originalBytes: number;
  optimizedBytes: number;
  wasOptimized: boolean;
  orientation: 'landscape' | 'portrait' | 'square';
  transformKey: string;
  durationMs: number;
}

export interface ImageAdjustOptions {
  rotationDeg?: number;
  brightness?: number; // percentage, default 100
  contrast?: number; // percentage, default 100
}

const MAX_ANALYSIS_EDGE = 2000;
const PNG_LOSSLESS_LIMIT_BYTES = 1.2 * 1024 * 1024;
const JPEG_OPTIMIZE_THRESHOLD_BYTES = 450 * 1024;
const JPEG_QUALITY = 0.92;

function estimateBase64Bytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

/**
 * Generates a crisp analysis copy preserving thin CAD lines, door arcs, and text.
 * - Preserves PNG losslessly up to 1.2 MB so linework is never blurred by JPEG artifacts.
 * - Applies user rotation, brightness, and contrast adjustments when supplied.
 * - Performs gentle adaptive luminance stretch on faint drawings of any resolution.
 */
export async function preprocessImageForAnalysis(
  dataUrl: string,
  originalMime: string,
  originalBytes: number,
  rotationDegOrOpts: number | ImageAdjustOptions = 0,
): Promise<PreprocessedAnalysisImage> {
  const t0 = performance.now();
  const opts: ImageAdjustOptions =
    typeof rotationDegOrOpts === 'number' ? { rotationDeg: rotationDegOrOpts } : rotationDegOrOpts;

  const rotated = (((opts.rotationDeg ?? 0) % 360) + 360) % 360;
  const brightness = Math.max(40, Math.min(200, Math.round(opts.brightness ?? 100)));
  const contrast = Math.max(50, Math.min(220, Math.round(opts.contrast ?? 100)));
  const hasUserAdjust = rotated !== 0 || brightness !== 100 || contrast !== 100;
  const transformKey = hasUserAdjust ? `r${rotated}-b${brightness}-c${contrast}` : 'default';

  const safeOriginalMime: 'image/png' | 'image/jpeg' | 'image/webp' =
    originalMime === 'image/png' || originalMime === 'image/webp' ? originalMime : 'image/jpeg';

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Could not decode uploaded image for preprocessing.'));
    el.src = dataUrl;
  });

  const srcW = img.naturalWidth;
  const srcH = img.naturalHeight;
  if (!srcW || !srcH) {
    throw new Error('Uploaded image has invalid dimensions.');
  }

  const swapAxes = rotated === 90 || rotated === 270;
  const logicalW = swapAxes ? srcH : srcW;
  const logicalH = swapAxes ? srcW : srcH;
  const orientation: 'landscape' | 'portrait' | 'square' =
    logicalW > logicalH * 1.08 ? 'landscape' : logicalH > logicalW * 1.08 ? 'portrait' : 'square';

  const maxEdge = Math.max(logicalW, logicalH);
  const needsResize = maxEdge > MAX_ANALYSIS_EDGE;
  const isSmallLosslessPng = safeOriginalMime === 'image/png' && originalBytes <= PNG_LOSSLESS_LIMIT_BYTES;
  const needsCompress =
    !isSmallLosslessPng &&
    (safeOriginalMime === 'image/png' ? originalBytes > PNG_LOSSLESS_LIMIT_BYTES : originalBytes > JPEG_OPTIMIZE_THRESHOLD_BYTES);

  if (!needsResize && !needsCompress && !hasUserAdjust) {
    const rawB64 = dataUrl.split(',')[1] || '';
    return {
      analysisBase64: rawB64,
      analysisMimeType: safeOriginalMime,
      widthPx: logicalW,
      heightPx: logicalH,
      originalBytes,
      optimizedBytes: originalBytes,
      wasOptimized: false,
      orientation,
      transformKey,
      durationMs: Math.round(performance.now() - t0),
    };
  }

  const scale = needsResize ? MAX_ANALYSIS_EDGE / maxEdge : 1;
  const outW = Math.max(1, Math.round(logicalW * scale));
  const outH = Math.max(1, Math.round(logicalH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const rawB64 = dataUrl.split(',')[1] || '';
    return {
      analysisBase64: rawB64,
      analysisMimeType: safeOriginalMime,
      widthPx: logicalW,
      heightPx: logicalH,
      originalBytes,
      optimizedBytes: originalBytes,
      wasOptimized: false,
      orientation,
      transformKey,
      durationMs: Math.round(performance.now() - t0),
    };
  }

  // Flatten transparent drawings onto pure white so dark walls remain sharp
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  if (brightness !== 100 || contrast !== 100) {
    ctx.filter = `brightness(${brightness}%) contrast(${contrast}%)`;
  }

  ctx.save();
  ctx.translate(outW / 2, outH / 2);
  ctx.rotate((rotated * Math.PI) / 180);
  const drawW = Math.round(srcW * scale);
  const drawH = Math.round(srcH * scale);
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();
  ctx.filter = 'none';

  // Gentle adaptive contrast stretch for low-contrast faint drawings at ANY resolution
  // (skip if user explicitly dialed custom brightness/contrast so their intent wins)
  let contrastEnhanced = false;
  if (brightness === 100 && contrast === 100) {
    try {
      const id = ctx.getImageData(0, 0, outW, outH);
      const data = id.data;
      const hist = new Uint32Array(256);
      let sampled = 0;
      const step = Math.max(1, Math.floor((outW * outH) / 16000)) * 4;
      for (let i = 0; i < data.length; i += step) {
        const luma = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
        hist[Math.max(0, Math.min(255, luma))]++;
        sampled++;
      }
      const lowTarget = Math.max(1, Math.floor(sampled * 0.01));
      const highTarget = Math.max(lowTarget + 1, Math.floor(sampled * 0.99));
      let acc = 0;
      let minLuma = 0;
      let maxLuma = 255;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= lowTarget) {
          minLuma = v;
          break;
        }
      }
      acc = 0;
      for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= highTarget) {
          maxLuma = v;
          break;
        }
      }
      const range = maxLuma - minLuma;
      if (range > 20 && range < 180) {
        const factor = 255 / range;
        for (let i = 0; i < data.length; i += 4) {
          data[i] = Math.max(0, Math.min(255, (data[i] - minLuma) * factor));
          data[i + 1] = Math.max(0, Math.min(255, (data[i + 1] - minLuma) * factor));
          data[i + 2] = Math.max(0, Math.min(255, (data[i + 2] - minLuma) * factor));
        }
        ctx.putImageData(id, 0, 0);
        contrastEnhanced = true;
      }
    } catch {
      // Leave image untouched if canvas pixel read is unavailable
    }
  }

  // Prefer lossless PNG for architectural PNGs when compact enough
  let outMime: 'image/png' | 'image/jpeg' =
    safeOriginalMime === 'image/png' && outW * outH <= 2_400_000 ? 'image/png' : 'image/jpeg';
  let outDataUrl = outMime === 'image/png' ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', JPEG_QUALITY);
  let outB64 = outDataUrl.split(',')[1] || '';
  let optimizedBytes = estimateBase64Bytes(outB64);

  if (outMime === 'image/png' && optimizedBytes > PNG_LOSSLESS_LIMIT_BYTES) {
    outMime = 'image/jpeg';
    outDataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    outB64 = outDataUrl.split(',')[1] || '';
    optimizedBytes = estimateBase64Bytes(outB64);
  }

  if (!needsResize && !hasUserAdjust && !contrastEnhanced && optimizedBytes >= originalBytes) {
    const rawB64 = dataUrl.split(',')[1] || '';
    return {
      analysisBase64: rawB64,
      analysisMimeType: safeOriginalMime,
      widthPx: logicalW,
      heightPx: logicalH,
      originalBytes,
      optimizedBytes: originalBytes,
      wasOptimized: false,
      orientation,
      transformKey,
      durationMs: Math.round(performance.now() - t0),
    };
  }

  return {
    analysisBase64: outB64,
    analysisMimeType: outMime,
    widthPx: outW,
    heightPx: outH,
    originalBytes,
    optimizedBytes,
    wasOptimized: true,
    orientation,
    transformKey,
    durationMs: Math.round(performance.now() - t0),
  };
}
