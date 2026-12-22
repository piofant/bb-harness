import { describe, expect, it } from "vitest";
import { computeRenderSize, fitPageWidth, MAX_CANVAS_PIXELS, MAX_CANVAS_SIDE, MAX_PORTRAIT_WIDTH, MIN_FITTED_WIDTH, pageIndexAt } from "../lib/layout";

describe("computeRenderSize", () => {
  it("fits the page to the CSS width at the device pixel ratio", () => {
    const size = computeRenderSize({ pageWidth: 960, pageHeight: 540, cssWidth: 400, devicePixelRatio: 1.5 });
    expect(size.outputScale).toBe(1.5);
    expect(size.pixelWidth).toBe(600);
    expect(size.pixelHeight).toBe(337);
  });

  it("caps the pixel ratio at 2 (phones report 3+)", () => {
    const size = computeRenderSize({ pageWidth: 960, pageHeight: 540, cssWidth: 390, devicePixelRatio: 3.5 });
    expect(size.outputScale).toBe(2);
    expect(size.pixelWidth).toBe(780);
  });

  it("treats missing or odd ratios as 1", () => {
    for (const dpr of [0, Number.NaN, -2, 0.5]) {
      expect(computeRenderSize({ pageWidth: 100, pageHeight: 100, cssWidth: 100, devicePixelRatio: dpr }).outputScale).toBe(1);
    }
  });

  it("keeps the canvas under the pixel budget", () => {
    const size = computeRenderSize({ pageWidth: 595, pageHeight: 842, cssWidth: 1800, devicePixelRatio: 2 });
    expect(size.pixelWidth * size.pixelHeight).toBeLessThanOrEqual(MAX_CANVAS_PIXELS);
    expect(size.outputScale).toBeLessThan(2);
    // Aspect ratio survives the downscale.
    expect(size.pixelHeight / size.pixelWidth).toBeCloseTo(842 / 595, 2);
  });

  it("keeps the longest side under the GPU limit for very tall pages", () => {
    const size = computeRenderSize({ pageWidth: 100, pageHeight: 10000, cssWidth: 400, devicePixelRatio: 2 });
    expect(Math.max(size.pixelWidth, size.pixelHeight)).toBeLessThanOrEqual(MAX_CANVAS_SIDE);
    expect(size.pixelWidth).toBeGreaterThanOrEqual(1);
  });

  it("never returns a zero-sized canvas", () => {
    const size = computeRenderSize({ pageWidth: 100, pageHeight: 100, cssWidth: 0, devicePixelRatio: 2 });
    expect(size.pixelWidth).toBeGreaterThanOrEqual(1);
    expect(size.pixelHeight).toBeGreaterThanOrEqual(1);
  });
});

describe("pageIndexAt", () => {
  const tops = [8, 240, 472, 704];
  it("returns the page whose top is above the reading line", () => {
    expect(pageIndexAt(tops, 0)).toBe(0);
    expect(pageIndexAt(tops, 239)).toBe(0);
    expect(pageIndexAt(tops, 240)).toBe(1);
    expect(pageIndexAt(tops, 10_000)).toBe(3);
  });
  it("handles an empty list", () => {
    expect(pageIndexAt([], 50)).toBe(0);
  });
});

describe("fitPageWidth", () => {
  it("fills the width with portrait pages, up to a readable maximum", () => {
    expect(fitPageWidth(400, 300, 1.414)).toBe(400);
    expect(fitPageWidth(1900, 1000, 1.414)).toBe(MAX_PORTRAIT_WIDTH);
  });
  it("shrinks a landscape page so it fits the visible height", () => {
    // Phone held sideways: 486 px column, 250 px visible, 16:9 slide.
    expect(fitPageWidth(486, 250, 0.5625)).toBe(444);
    expect(fitPageWidth(800, 330, 0.5625)).toBe(586);
  });
  it("keeps the column width when the slide already fits", () => {
    expect(fitPageWidth(400, 800, 0.5625)).toBe(400);
  });
  it("falls back to the column width without a height and never goes below the minimum", () => {
    expect(fitPageWidth(800, 0, 0.5625)).toBe(800);
    expect(fitPageWidth(800, 60, 0.5625)).toBe(MIN_FITTED_WIDTH);
    expect(fitPageWidth(0, 300, 0.5625)).toBe(0);
  });
});
