/** Phones report DPR 2.6–3.5; beyond 2 the extra pixels cost memory, not clarity. */
export const MAX_OUTPUT_SCALE = 2;
/** ~16 MB of RGBA per canvas. A 2560×1440 slide at 1000 CSS px × 2 fits. */
export const MAX_CANVAS_PIXELS = 4096 * 1024;
/** Mobile GPUs reject textures past 4096 px on a side. */
export const MAX_CANVAS_SIDE = 4096;

export interface RenderSizeInput {
  /** Page size at scale 1 (PDF points, rotation applied). */
  pageWidth: number;
  pageHeight: number;
  /** Width the page occupies on screen, in CSS pixels. */
  cssWidth: number;
  devicePixelRatio: number;
}

export interface RenderSize {
  /** Scale to pass to `page.getViewport`. */
  scale: number;
  pixelWidth: number;
  pixelHeight: number;
  /** Device pixels per CSS pixel actually used (≤ MAX_OUTPUT_SCALE). */
  outputScale: number;
}

/**
 * Fit-to-width render size with the pixel ratio capped at 2 and the canvas
 * capped in area and side length, so a long document does not exhaust a
 * phone's canvas memory.
 */
export function computeRenderSize(input: RenderSizeInput): RenderSize {
  const { pageWidth, pageHeight } = input;
  const cssWidth = Math.max(1, input.cssWidth);
  const dpr = Number.isFinite(input.devicePixelRatio) && input.devicePixelRatio > 0
    ? input.devicePixelRatio
    : 1;
  const cssScale = cssWidth / pageWidth;
  const cssHeight = pageHeight * cssScale;
  let outputScale = Math.min(Math.max(dpr, 1), MAX_OUTPUT_SCALE);
  const area = cssWidth * cssHeight * outputScale * outputScale;
  if (area > MAX_CANVAS_PIXELS) {
    outputScale *= Math.sqrt(MAX_CANVAS_PIXELS / area);
  }
  const longest = Math.max(cssWidth, cssHeight) * outputScale;
  if (longest > MAX_CANVAS_SIDE) {
    outputScale *= MAX_CANVAS_SIDE / longest;
  }
  const scale = cssScale * outputScale;
  return {
    scale,
    pixelWidth: Math.max(1, Math.floor(pageWidth * scale)),
    pixelHeight: Math.max(1, Math.floor(pageHeight * scale)),
    outputScale,
  };
}

/**
 * Index of the page under the reading line `y` (scroll coordinates), given
 * each page's top offset in document order.
 */
export function pageIndexAt(tops: readonly number[], y: number): number {
  let index = 0;
  for (let i = 0; i < tops.length; i += 1) {
    if (tops[i]! <= y) index = i;
    else break;
  }
  return index;
}

/** Landscape pages are never squeezed below this width just to fit a very short screen. */
export const MIN_FITTED_WIDTH = 240;
/**
 * Portrait pages stop growing here (an A4 page at about 1.25× its printed
 * size, like pdf.js's auto zoom cap); wider would only blur under the canvas
 * pixel cap.
 */
export const MAX_PORTRAIT_WIDTH = 1000;

/**
 * CSS width for one page, like pdf.js's "auto" zoom: portrait pages fill the
 * column width up to MAX_PORTRAIT_WIDTH (read by scrolling); landscape pages
 * (slides) shrink so the whole page fits the visible height, e.g. a phone
 * held sideways.
 */
export function fitPageWidth(columnWidth: number, availableHeight: number, aspect: number): number {
  if (!(columnWidth > 0)) return 0;
  if (!(aspect > 0)) return columnWidth;
  if (aspect >= 1) return Math.min(columnWidth, MAX_PORTRAIT_WIDTH);
  if (!(availableHeight > 0)) return columnWidth;
  const fitted = Math.floor(availableHeight / aspect);
  return Math.min(columnWidth, Math.max(fitted, Math.min(columnWidth, MIN_FITTED_WIDTH)));
}
