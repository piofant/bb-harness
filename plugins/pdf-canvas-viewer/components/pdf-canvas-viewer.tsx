import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MouseEvent, ReactNode } from "react";
import {
  experimental_Icon as Icon,
  experimental_saveFile as saveFile,
  experimental_usePluginId as usePluginId,
} from "@get-bb/plugin-sdk/app";
import type { PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import type { PDFDocumentLoadingTask, PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";
import { assetPrefix } from "../lib/asset-url";
import { fetchPdfBytes, PdfOpenError } from "../lib/fetch-pdf";
import { fileName, fileUrl } from "../lib/file-url";
import { computeRenderSize, fitPageWidth, pageIndexAt } from "../lib/layout";
import { loadPdfjs } from "../lib/pdfjs";
import { RenderQueue } from "../lib/render-queue";

/** Pages within this margin of the visible area are drawn. */
const NEAR_MARGIN = "150% 0px 150% 0px";
/** Drawn pages are freed only beyond this wider margin, so edge scrolling does not thrash. */
const KEEP_MARGIN = "300% 0px 300% 0px";
/** Page sizes are read up front for this many pages so scrolling does not jump. */
const PREFETCH_SIZES_LIMIT = 300;
/** The reading line for “page N of M”, as a fraction of the visible height. */
const READING_LINE = 0.35;
const RESIZE_SETTLE_MS = 150;
/** Without IntersectionObserver only the first pages are drawn. */
const FALLBACK_PAGES = 3;
/** Above bb's panels, drawers and dialogs, below its toasts (sonner uses 999999999). */
const FULLSCREEN_Z_INDEX = 999999000;

type DocState =
  | { status: "loading"; loaded: number; total: number | null }
  | { status: "error"; message: string }
  | { status: "ready"; doc: PDFDocumentProxy; firstAspect: number };

interface PageVisibility {
  /** Near the screen: draw. */
  near: boolean;
  /** Within the keep margin: hold the drawn canvas. */
  keep: boolean;
}

interface Visibility {
  observe(element: HTMLElement, onChange: (state: PageVisibility) => void): () => void;
  /** Pixels between the element and the visible area (0 when on screen). */
  distance(element: HTMLElement | null): number;
}

const BUTTON_CLASS =
  "inline-flex h-8 items-center justify-center rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

export function describeError(error: unknown): string {
  if (error instanceof PdfOpenError) return error.message;
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (name === "PasswordException") return "файл защищён паролем — скачайте его";
  if (name === "InvalidPDFException") return "файл повреждён или это не PDF";
  // Chrome: "Failed to fetch"; Safari/WKWebView: "Load failed"; Firefox: "NetworkError…".
  if (name === "TypeError" && /failed to fetch|load failed|networkerror|network/iu.test(message)) {
    return "нет связи с сервером";
  }
  if (message) return message;
  return String(error);
}

function releaseCanvas(element: Element): void {
  if (element instanceof HTMLCanvasElement) {
    // Zero-sized canvases let the browser drop the backing store right away.
    element.width = 0;
    element.height = 0;
  }
  element.remove();
}

function clearHost(host: HTMLElement | null): void {
  if (host === null) return;
  for (const child of Array.from(host.children)) releaseCanvas(child);
}

function isCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

function usePdfDocument(url: string, attempt: number): DocState {
  const pluginId = usePluginId();
  const [state, setState] = useState<DocState>({ status: "loading", loaded: 0, total: null });

  useEffect(() => {
    const controller = new AbortController();
    let task: PDFDocumentLoadingTask | null = null;
    let disposed = false;
    let lastReported = -1;
    setState({ status: "loading", loaded: 0, total: null });

    const onProgress = (loaded: number, total: number | null) => {
      if (disposed) return;
      // Re-render per percent (or per 512 KB without a length), not per chunk.
      const mark = total !== null ? Math.floor((Math.min(loaded, total) / total) * 100) : Math.floor(loaded / 524288);
      if (mark === lastReported) return;
      lastReported = mark;
      setState({ status: "loading", loaded, total });
    };

    void (async () => {
      const [bytes, pdfjs] = await Promise.all([
        fetchPdfBytes(url, controller.signal, onProgress),
        loadPdfjs(),
      ]);
      if (disposed) return;
      const prefix = (directory: "wasm" | "cmaps" | "standard_fonts" | "iccs") =>
        assetPrefix(pluginId, directory, pdfjs.version, window.location.href);
      task = pdfjs.getDocument({
        data: bytes,
        // Decoders for scans (JPEG 2000, JBIG2, CCITT), CJK CMaps, the 14
        // standard fonts and the CMYK profile come from this plugin's server.
        wasmUrl: prefix("wasm"),
        cMapUrl: prefix("cmaps"),
        cMapPacked: true,
        standardFontDataUrl: prefix("standard_fonts"),
        iccUrl: prefix("iccs"),
        // All four are absolute same-origin URLs, so pdf.js fetches them from
        // the worker (a blob: worker shares the page's origin and cookies).
        // Forcing main-thread fetch would switch off ICC colour handling.
      });
      const doc = await task.promise;
      if (doc.numPages < 1) throw new PdfOpenError("в документе нет страниц");
      const first = await doc.getPage(1);
      const base = first.getViewport({ scale: 1 });
      if (disposed) return;
      setState({ status: "ready", doc, firstAspect: base.height / base.width });
    })().catch((error: unknown) => {
      if (disposed || controller.signal.aborted) return;
      setState({ status: "error", message: describeError(error) });
    });

    return () => {
      disposed = true;
      controller.abort();
      if (task !== null) void task.destroy();
    };
  }, [url, attempt, pluginId]);

  return state;
}

function DownloadLink({ url, name, className, children }: {
  url: string;
  name: string;
  className?: string;
  children: ReactNode;
}) {
  const onClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault();
      // bb's save hands the file to the browser or to the mobile app's share
      // sheet; a plain download link is the fallback on hosts without it.
      Promise.resolve()
        .then(() => saveFile({ fileName: name, url }))
        .catch(() => {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = name;
          anchor.rel = "noopener";
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        });
    },
    [name, url],
  );
  return (
    <a href={url} download={name} className={className} onClick={onClick}>
      {children}
    </a>
  );
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  aspect: number;
  /** On-screen CSS width of this page; 0 until the column is measured. */
  cssWidth: number;
  /** True when the page is narrower than the column (a landscape page fitted to the height). */
  fitted: boolean;
  snap: boolean;
  queue: RenderQueue;
  visibility: Visibility | null;
  onAspect: (index: number, aspect: number) => void;
  registerHolder: (index: number, element: HTMLDivElement | null) => void;
}

const PdfPage = memo(function PdfPage({
  doc,
  pageNumber,
  aspect,
  cssWidth,
  fitted,
  snap,
  queue,
  visibility,
  onAspect,
  registerHolder,
}: PdfPageProps) {
  const holderRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const renderedWidth = useRef(0);
  const [{ near, keep }, setVisible] = useState<PageVisibility>({ near: false, keep: false });
  const [status, setStatus] = useState<"idle" | "rendered" | "error">("idle");
  const [retry, setRetry] = useState(0);

  const setHolder = useCallback(
    (element: HTMLDivElement | null) => {
      holderRef.current = element;
      registerHolder(pageNumber - 1, element);
    },
    [pageNumber, registerHolder],
  );

  useEffect(() => {
    const element = holderRef.current;
    if (element === null || visibility === null) return;
    return visibility.observe(element, setVisible);
  }, [visibility]);

  // Draw (or redraw at a new width) while near the visible area.
  useEffect(() => {
    if (!near || cssWidth <= 0 || renderedWidth.current === cssWidth) return;
    const priority = () => visibility?.distance(holderRef.current) ?? pageNumber;
    return queue.enqueue(async (signal) => {
      try {
        const page = await doc.getPage(pageNumber);
        if (signal.aborted) return;
        const base = page.getViewport({ scale: 1 });
        onAspect(pageNumber - 1, base.height / base.width);
        const size = computeRenderSize({
          pageWidth: base.width,
          pageHeight: base.height,
          cssWidth,
          devicePixelRatio: window.devicePixelRatio,
        });
        const viewport = page.getViewport({ scale: size.scale });
        const canvas = document.createElement("canvas");
        canvas.width = size.pixelWidth;
        canvas.height = size.pixelHeight;
        canvas.style.cssText = "display:block;width:100%;height:100%";
        const task = page.render({ canvas, viewport });
        const cancel = () => task.cancel();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          await task.promise;
        } catch (error) {
          releaseCanvas(canvas);
          throw error;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
        const host = hostRef.current;
        if (signal.aborted || host === null) {
          releaseCanvas(canvas);
          return;
        }
        clearHost(host); // the previous width's canvas stays up until now
        host.appendChild(canvas);
        renderedWidth.current = cssWidth;
        setStatus("rendered");
      } catch (error) {
        if (signal.aborted || isCancelled(error)) return;
        // Forget the last good width, so returning to it redraws instead of
        // leaving the error over a stale canvas.
        renderedWidth.current = 0;
        setStatus("error");
      }
    }, priority);
  }, [near, cssWidth, retry, doc, pageNumber, queue, onAspect, visibility]);

  // Free the canvas once the page is well out of view.
  useEffect(() => {
    if (keep || renderedWidth.current === 0) return;
    clearHost(hostRef.current);
    renderedWidth.current = 0;
    setStatus("idle");
    doc.getPage(pageNumber).then((page) => page.cleanup(), () => {});
  }, [keep, doc, pageNumber]);

  useEffect(() => {
    const host = hostRef.current;
    return () => clearHost(host);
  }, []);

  return (
    <div
      ref={setHolder}
      data-page-number={pageNumber}
      data-page-status={status}
      className="relative w-full overflow-hidden bg-white shadow-sm ring-1 ring-border"
      style={{
        // A fitted page has explicit pixels and sits centred; a full-width one
        // keeps its proportions through padding (works without aspect-ratio).
        ...(fitted
          ? { width: `${cssWidth}px`, height: `${Math.round(cssWidth * aspect)}px`, alignSelf: "center" }
          : { height: 0, paddingBottom: `${aspect * 100}%` }),
        ...(snap ? { scrollSnapAlign: fitted ? "center" : "start" } : {}),
      }}
    >
      <div ref={hostRef} className="absolute inset-0" role="img" aria-label={`Страница ${pageNumber}`} />
      {status === "rendered" ? null : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-white text-xs text-neutral-500">
          {status === "error" ? (
            <>
              <span>Не удалось отрисовать страницу {pageNumber}</span>
              <button
                type="button"
                className={BUTTON_CLASS}
                onClick={() => {
                  renderedWidth.current = 0;
                  setStatus("idle");
                  setRetry((value) => value + 1);
                }}
              >
                Повторить
              </button>
            </>
          ) : (
            <span className="inline-flex items-center gap-2">
              {/* Only pages about to be drawn spin; a long document must not animate them all. */}
              {near ? <Icon name="Spinner" className="size-4 animate-spin" aria-hidden /> : null}
              {pageNumber}
            </span>
          )}
        </div>
      )}
    </div>
  );
});

interface ReadingPosition {
  page: number;
  /** Offset into the page as a share of its height. */
  fraction: number;
}

interface ViewSize {
  /** Content width of the page column. */
  width: number;
  /** Visible height for a page: the scroll area minus the column's vertical padding. */
  height: number;
}

function useSettledSize(scroll: HTMLElement | null, column: HTMLElement | null): ViewSize {
  const [size, setSize] = useState<ViewSize>({ width: 0, height: 0 });
  useEffect(() => {
    if (scroll === null || column === null) return;
    const measure = (): ViewSize => {
      const style = getComputedStyle(column);
      const horizontal = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const vertical = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      return {
        width: Math.max(0, Math.floor(column.clientWidth - horizontal)),
        height: Math.max(0, Math.floor(scroll.clientHeight - vertical)),
      };
    };
    const apply = () =>
      setSize((previous) => {
        const next = measure();
        return previous.width === next.width && previous.height === next.height ? previous : next;
      });
    apply();
    if (typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(apply, RESIZE_SETTLE_MS);
    });
    observer.observe(scroll);
    observer.observe(column);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [scroll, column]);
  return size;
}

/**
 * Fullscreen: the viewer is portalled over the whole bb app (works in any
 * WebView), and where the browser allows it the page also enters the
 * Fullscreen API so Android hides its status and navigation bars. Leaving the
 * API fullscreen (back gesture, Esc) leaves the viewer's fullscreen too.
 */
function useFullscreen(onToggle: () => void) {
  const [active, setActive] = useState(false);
  const activeRef = useRef(false);
  const usingApi = useRef(false);
  const leaveApi = useCallback(() => {
    if (!usingApi.current) return;
    usingApi.current = false;
    if (document.fullscreenElement) void Promise.resolve(document.exitFullscreen()).catch(() => {});
  }, []);
  const enter = useCallback(() => {
    onToggle();
    activeRef.current = true;
    const root = document.documentElement;
    if (document.fullscreenEnabled && typeof root.requestFullscreen === "function" && !document.fullscreenElement) {
      usingApi.current = true;
      let request: Promise<void> | undefined;
      try {
        // Called inside the click, as browsers require a user gesture.
        request = root.requestFullscreen({ navigationUI: "hide" });
      } catch {
        usingApi.current = false;
      }
      // Old engines return undefined instead of a promise.
      Promise.resolve(request).then(
        () => {
          // Left the viewer's fullscreen before the browser got there: undo it.
          if (!activeRef.current && document.fullscreenElement) {
            void Promise.resolve(document.exitFullscreen()).catch(() => {});
          }
        },
        () => {
          usingApi.current = false;
        },
      );
    }
    setActive(true);
  }, [onToggle]);
  const exit = useCallback(() => {
    onToggle();
    activeRef.current = false;
    leaveApi();
    setActive(false);
  }, [onToggle, leaveApi]);
  useEffect(() => {
    if (!active) return;
    const onChange = () => {
      if (activeRef.current && usingApi.current && !document.fullscreenElement) {
        usingApi.current = false;
        activeRef.current = false;
        onToggle();
        setActive(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Capture phase: Esc closes the viewer's fullscreen, not bb's own UI.
      event.preventDefault();
      event.stopPropagation();
      exit();
    };
    document.addEventListener("fullscreenchange", onChange);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [active, exit, onToggle]);
  // Closing the tab while fullscreen must not leave the page in fullscreen.
  useEffect(
    () => () => {
      activeRef.current = false;
      leaveApi();
    },
    [leaveApi],
  );
  return { active, enter, exit };
}

function createVisibility(root: HTMLElement): { visibility: Visibility; dispose: () => void } {
  const distance = (element: HTMLElement | null) => {
    if (element === null) return Number.POSITIVE_INFINITY;
    const view = root.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (box.bottom < view.top) return view.top - box.bottom;
    if (box.top > view.bottom) return box.top - view.bottom;
    return 0;
  };
  if (typeof IntersectionObserver === "undefined") {
    return {
      visibility: {
        observe(element, onChange) {
          const first = Number(element.dataset.pageNumber) <= FALLBACK_PAGES;
          onChange({ near: first, keep: first });
          return () => {};
        },
        distance,
      },
      dispose: () => {},
    };
  }
  const listeners = new Map<Element, { state: PageVisibility; onChange: (state: PageVisibility) => void }>();
  const update = (entries: IntersectionObserverEntry[], key: keyof PageVisibility) => {
    for (const entry of entries) {
      const listener = listeners.get(entry.target);
      if (listener === undefined || listener.state[key] === entry.isIntersecting) continue;
      listener.state = { ...listener.state, [key]: entry.isIntersecting };
      listener.onChange(listener.state);
    }
  };
  const nearObserver = new IntersectionObserver((entries) => update(entries, "near"), {
    root,
    rootMargin: NEAR_MARGIN,
  });
  const keepObserver = new IntersectionObserver((entries) => update(entries, "keep"), {
    root,
    rootMargin: KEEP_MARGIN,
  });
  return {
    visibility: {
      observe(element, onChange) {
        listeners.set(element, { state: { near: false, keep: false }, onChange });
        keepObserver.observe(element);
        nearObserver.observe(element);
        return () => {
          listeners.delete(element);
          nearObserver.unobserve(element);
          keepObserver.unobserve(element);
        };
      },
      distance,
    },
    dispose: () => {
      nearObserver.disconnect();
      keepObserver.disconnect();
    },
  };
}

function PdfPages({ doc, firstAspect, url, name }: {
  doc: PDFDocumentProxy;
  firstAspect: number;
  url: string;
  name: string;
}) {
  const numPages = doc.numPages;
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const [columnElement, setColumnElement] = useState<HTMLDivElement | null>(null);
  const size = useSettledSize(scrollElement, columnElement);
  const pluginId = usePluginId();
  const [aspects, setAspects] = useState<number[]>(() => Array.from({ length: numPages }, () => firstAspect));
  const [current, setCurrent] = useState(1);
  /** Top visible page and how far into it the view is (0..1), updated on scroll. */
  const readingPos = useRef<ReadingPosition | "top">("top");
  /** Position to restore once the new layout is in place (fullscreen, rotation, resize). */
  const restorePos = useRef<ReadingPosition | "top" | null>(null);
  const toggleButton = useRef<HTMLButtonElement | null>(null);
  const focusToggle = useRef(false);
  const holders = useRef<(HTMLDivElement | null)[]>([]);
  const frame = useRef(0);
  const queue = useMemo(() => new RenderQueue(1), [doc]);
  useEffect(() => () => queue.clear(), [queue]);

  const applyAspects = useCallback((updates: ReadonlyArray<readonly [number, number]>) => {
    setAspects((previous) => {
      let next: number[] | null = null;
      for (const [index, aspect] of updates) {
        if (!Number.isFinite(aspect) || aspect <= 0) continue;
        if (Math.abs((previous[index] ?? 0) - aspect) < 0.001) continue;
        next ??= previous.slice();
        next[index] = aspect;
      }
      return next ?? previous;
    });
  }, []);
  const onAspect = useCallback((index: number, aspect: number) => applyAspects([[index, aspect]]), [applyAspects]);

  // Read page sizes up front so placeholders already have the right height.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const limit = Math.min(numPages, PREFETCH_SIZES_LIMIT);
      let batch: Array<readonly [number, number]> = [];
      for (let pageNumber = 2; pageNumber <= limit; pageNumber += 1) {
        try {
          const page = await doc.getPage(pageNumber);
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          batch.push([pageNumber - 1, base.height / base.width]);
        } catch {
          if (cancelled) return;
          // A broken page keeps the first page's proportions; its render shows the error.
        }
        if (batch.length >= 25) {
          applyAspects(batch);
          batch = [];
        }
      }
      if (!cancelled && batch.length > 0) applyAspects(batch);
    })();
    return () => {
      cancelled = true;
    };
  }, [doc, numPages, applyAspects]);

  const [visibility, setVisibility] = useState<Visibility | null>(null);
  useEffect(() => {
    if (scrollElement === null) return;
    const created = createVisibility(scrollElement);
    setVisibility(created.visibility);
    return created.dispose;
  }, [scrollElement]);

  const registerHolder = useCallback((index: number, element: HTMLDivElement | null) => {
    holders.current[index] = element;
  }, []);

  const updateCurrent = useCallback(() => {
    const root = scrollElement;
    if (root === null) return;
    const scrollable = root.scrollHeight > root.clientHeight + 2;
    const tops = holders.current.slice(0, numPages).map((holder) => holder?.offsetTop ?? 0);
    const topIndex = pageIndexAt(tops, root.scrollTop);
    const topHolder = holders.current[topIndex];
    if (root.scrollTop <= 0) {
      readingPos.current = "top";
    } else if (topHolder && topHolder.offsetHeight > 0) {
      readingPos.current = {
        page: topIndex + 1,
        fraction: (root.scrollTop - topHolder.offsetTop) / topHolder.offsetHeight,
      };
    }
    if (scrollable && root.scrollTop + root.clientHeight >= root.scrollHeight - 2) {
      setCurrent(numPages);
      return;
    }
    setCurrent(pageIndexAt(tops, root.scrollTop + root.clientHeight * READING_LINE) + 1);
  }, [numPages, scrollElement]);

  const onScroll = useCallback(() => {
    if (frame.current !== 0) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      updateCurrent();
    });
  }, [updateCurrent]);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const keepPosition = useCallback(() => {
    restorePos.current = readingPos.current;
    focusToggle.current = true;
  }, []);
  const fullscreen = useFullscreen(keepPosition);

  // Page widths depend on the column width, and on the height only when some
  // page is landscape. When they change, put the reader back where they were.
  const landscape = aspects.some((aspect) => aspect < 1);
  const layoutKey = `${size.width}|${landscape ? size.height : "-"}`;
  const lastLayoutKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (size.width <= 0) return;
    if (lastLayoutKey.current !== null && lastLayoutKey.current !== layoutKey && restorePos.current === null) {
      restorePos.current = readingPos.current;
    }
    lastLayoutKey.current = layoutKey;
    const target = restorePos.current;
    if (target === null || scrollElement === null || !scrollElement.isConnected) return;
    if (target === "top") {
      restorePos.current = null;
      scrollElement.scrollTop = 0;
      return;
    }
    const holder = holders.current[target.page - 1];
    // Right after a fullscreen switch the holders already live in the new
    // scroll area while this state still points at the old one: wait for it.
    if (!holder || !scrollElement.contains(holder)) return;
    restorePos.current = null;
    scrollElement.scrollTop = Math.max(0, holder.offsetTop + target.fraction * holder.offsetHeight);
  }, [layoutKey, size.width, scrollElement, fullscreen.active]);

  // The toggle button is re-created on the other side of the portal; keep focus on it.
  useEffect(() => {
    if (!focusToggle.current) return;
    focusToggle.current = false;
    toggleButton.current?.focus({ preventScroll: true });
  }, [fullscreen.active]);

  // A deck of landscape slides (each fits the screen) pages slide by slide in fullscreen.
  const snap = fullscreen.active && aspects.every((aspect) => aspect < 1);

  const viewer = (
    <div className="flex h-full min-h-0 flex-col bg-background" data-pdf-canvas-viewer="" data-fullscreen={fullscreen.active ? "" : undefined}>
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-3 text-xs text-muted-foreground">
        <span role="status" aria-live="polite" data-testid="pdf-page-status">
          Страница {current} из {numPages}
        </span>
        <div className="flex items-center gap-1">
          <DownloadLink url={url} name={name} className="px-2 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
            Скачать
          </DownloadLink>
          <button
            ref={toggleButton}
            type="button"
            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            aria-label={fullscreen.active ? "Выйти из полноэкранного режима" : "На весь экран"}
            title={fullscreen.active ? "Выйти из полноэкранного режима" : "На весь экран"}
            onClick={fullscreen.active ? fullscreen.exit : fullscreen.enter}
          >
            <Icon name={fullscreen.active ? "Minimize2" : "Maximize2"} className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      <div
        ref={setScrollElement}
        className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
        // We restore the reading position ourselves after a re-layout.
        style={{ overflowAnchor: "none", ...(snap ? { scrollSnapType: "y mandatory" } : {}) }}
        onScroll={onScroll}
      >
        <div ref={setColumnElement} className="flex flex-col gap-2 p-2 sm:gap-3 sm:p-3">
          {aspects.map((aspect, index) => {
            const cssWidth = fitPageWidth(size.width, size.height, aspect);
            return (
            <PdfPage
              key={index}
              doc={doc}
              pageNumber={index + 1}
              aspect={aspect}
              cssWidth={cssWidth}
              fitted={cssWidth > 0 && cssWidth < size.width}
              snap={snap}
              queue={queue}
              visibility={visibility}
              onAspect={onAspect}
              registerHolder={registerHolder}
            />
            );
          })}
        </div>
      </div>
    </div>
  );

  if (!fullscreen.active) return viewer;
  return (
    <>
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
        Открыто на весь экран
        <button type="button" className={BUTTON_CLASS} onClick={fullscreen.exit}>
          Вернуть в панель
        </button>
      </div>
      {createPortal(
        <div
          data-bb-plugin={pluginId}
          data-bb-plugin-root=""
          data-pdf-canvas-fullscreen=""
          role="dialog"
          aria-modal="true"
          aria-label={`${name} — на весь экран`}
          className="fixed inset-0 flex flex-col bg-background text-foreground"
          style={{
            zIndex: FULLSCREEN_Z_INDEX,
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
            paddingLeft: "env(safe-area-inset-left)",
            paddingRight: "env(safe-area-inset-right)",
          }}
        >
          {viewer}
        </div>,
        document.body,
      )}
    </>
  );
}

function PdfViewerBody({ url, path }: { url: string; path: string }) {
  const [attempt, setAttempt] = useState(0);
  const state = usePdfDocument(url, attempt);
  const name = fileName(path);

  if (state.status === "error") {
    return (
      <div className="flex h-full min-h-0 items-center justify-center p-6">
        <div className="max-w-md space-y-3 text-center" role="alert">
          <p className="text-sm text-destructive">Не удалось открыть PDF: {state.message}</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button type="button" className={BUTTON_CLASS} onClick={() => setAttempt((value) => value + 1)}>
              Повторить
            </button>
            <DownloadLink url={url} name={name} className={BUTTON_CLASS}>
              Скачать файл
            </DownloadLink>
          </div>
        </div>
      </div>
    );
  }

  if (state.status === "loading") {
    const percent = state.total !== null && state.total > 0
      ? Math.min(100, Math.floor((state.loaded / state.total) * 100))
      : null;
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 p-6 text-sm text-muted-foreground">
        <div className="inline-flex items-center gap-2" role="status" aria-label={`Загрузка ${path}`}>
          <Icon name="Spinner" className="size-4 animate-spin" aria-hidden />
          Загрузка PDF…{percent !== null && state.loaded > 0 ? ` ${percent}%` : ""}
        </div>
        <DownloadLink url={url} name={name} className="text-xs underline underline-offset-2 hover:text-foreground">
          Скачать файл
        </DownloadLink>
      </div>
    );
  }

  return <PdfPages key={attempt} doc={state.doc} firstAspect={state.firstAspect} url={url} name={name} />;
}

/** `fileOpener` component: pdf.js pages on canvas, no browser PDF plug-in needed. */
export function PdfCanvasViewer({ path, source, Original }: PluginFileOpenerProps) {
  const url = useMemo(
    () => fileUrl(path, source),
    // `source` is a fresh object on every render; key on its fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [path, source.kind, source.environmentId, source.projectId, source.threadId, source.experimental_hostId],
  );
  if (url === null) return <Original />;
  return <PdfViewerBody key={url} url={url} path={path} />;
}
