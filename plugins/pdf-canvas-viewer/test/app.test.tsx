// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginFileOpenerProps, PluginFileOpenerRegistration } from "@get-bb/plugin-sdk/app";
import { describeError } from "../components/pdf-canvas-viewer";

const saveFile = vi.fn(async (_request: unknown) => "started" as const);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_saveFile: (request: unknown) => saveFile(request),
}));

// pdf.js itself needs a real canvas; the viewer logic is tested against a fake.
interface FakePage {
  cleanup: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
  getViewport: (args: { scale: number }) => { width: number; height: number };
}
let pages: FakePage[] = [];
const destroy = vi.fn(async () => {});
const getDocument = vi.fn((_params: Record<string, unknown>) => ({
  promise: Promise.resolve({
    numPages: pages.length,
    getPage: async (n: number) => pages[n - 1]!,
  }),
  destroy,
}));
vi.mock("../lib/pdfjs", () => ({
  loadPdfjs: async () => ({ getDocument, version: "6.5.438" }),
}));

function fakePage(width: number, height: number): FakePage {
  return {
    cleanup: vi.fn(() => true),
    render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
    getViewport: ({ scale }) => ({ width: width * scale, height: height * scale }),
  };
}

// IntersectionObserver stub the tests can drive. The viewer uses two: a
// "near" one (draw) and a wider "keep" one (hold the canvas).
const observed = new Map<Element, Map<string, IntersectionObserverCallback>>();
let initiallyVisible: (element: Element) => boolean = () => true;
class FakeIntersectionObserver {
  constructor(
    private readonly callback: IntersectionObserverCallback,
    private readonly options: IntersectionObserverInit = {},
  ) {}
  observe(element: Element) {
    const byMargin = observed.get(element) ?? new Map();
    byMargin.set(this.options.rootMargin ?? "", this.callback);
    observed.set(element, byMargin);
    const isIntersecting = initiallyVisible(element);
    this.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], this as never);
  }
  unobserve(element: Element) {
    observed.get(element)?.delete(this.options.rootMargin ?? "");
  }
  disconnect() {}
}
function setVisible(pageNumber: number, near: boolean, keep: boolean) {
  const element = document.querySelector(`[data-page-number="${pageNumber}"]`)!;
  act(() => {
    for (const [margin, callback] of observed.get(element)!) {
      const isIntersecting = margin.startsWith("300%") ? keep : near;
      callback([{ target: element, isIntersecting } as IntersectionObserverEntry], {} as never);
    }
  });
}

let opener: PluginFileOpenerRegistration;
const Original = () => <div>bb preview</div>;
const hostSource = { kind: "host" as const, threadId: "thr_1", environmentId: null, projectId: null };
const PDF_URL = "/api/v1/threads/thr_1/host-files/home/user/deck.pdf";

function pdfResponse() {
  return new Response(new TextEncoder().encode("%PDF-1.7 fake"), {
    headers: { "content-type": "application/pdf" },
  });
}

function open(props: Partial<PluginFileOpenerProps> = {}) {
  return renderSlot(
    opener,
    { path: "/home/user/deck.pdf", source: hostSource, Original, ...props },
    { pluginId: "pdf-canvas-viewer" },
  );
}

beforeAll(async () => {
  const app = await loadPluginApp(() => import("../app"));
  opener = app.fileOpeners[0]!;
});

beforeEach(() => {
  pages = [fakePage(960, 540), fakePage(960, 540), fakePage(595, 842)];
  observed.clear();
  initiallyVisible = () => true;
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 400 });
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 3 });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
});

describe("registration", () => {
  it("opens .pdf files", () => {
    expect(opener.id).toBe("pdf");
    expect(opener.extensions).toEqual(["pdf"]);
  });
});

describe("PdfCanvasViewer", () => {
  it("falls back to bb's preview when the source has no thread or environment", () => {
    open({ source: { kind: "host", threadId: null, environmentId: null, projectId: null } });
    expect(screen.getByText("bb preview")).toBeTruthy();
  });

  it("shows an error with retry and a download link, and retries", async () => {
    const fetchMock = vi.fn(async () => new Response("boom", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    open();
    expect(await screen.findByText("Не удалось открыть PDF: сервер ответил 500")).toBeTruthy();
    const download = screen.getByText("Скачать файл").closest("a")!;
    expect(download.getAttribute("href")).toBe(PDF_URL);
    expect(download.getAttribute("download")).toBe("deck.pdf");

    fetchMock.mockImplementation(async () => pdfResponse());
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    expect(await screen.findByText("Страница 1 из 3")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows a loading state before the document is ready", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    open();
    expect(screen.getByRole("status", { name: "Загрузка /home/user/deck.pdf" }).textContent).toContain("Загрузка PDF…");
  });

  it("draws pages fit to width with the pixel ratio capped at 2", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(3));
    const canvases = Array.from(document.querySelectorAll("canvas"));
    expect(canvases.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [800, 450],
      [800, 450],
      [800, 1132],
    ]);
    // The portrait page's placeholder takes its real proportions.
    const third = document.querySelector<HTMLElement>('[data-page-number="3"]')!;
    expect(third.style.paddingBottom).toMatch(/^141\.5/u);
  });

  it("frees a page's canvas when it scrolls far away and redraws it on return", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(document.querySelectorAll("canvas").length).toBe(3));
    // Out of the draw zone but still within the keep zone: the canvas stays.
    setVisible(3, false, true);
    expect(document.querySelectorAll("canvas").length).toBe(3);
    setVisible(3, false, false);
    await waitFor(() => expect(document.querySelectorAll("canvas").length).toBe(2));
    expect(document.querySelector('[data-page-number="3"]')!.getAttribute("data-page-status")).toBe("idle");
    await waitFor(() => expect(pages[2]!.cleanup).toHaveBeenCalled());
    setVisible(3, true, true);
    await waitFor(() => expect(document.querySelectorAll("canvas").length).toBe(3));
    expect(pages[2]!.render).toHaveBeenCalledTimes(2);
  });

  it("shows a per-page error with retry when a page fails to draw", async () => {
    pages[1]!.render.mockImplementationOnce(() => ({ promise: Promise.reject(new Error("bad page")), cancel: vi.fn() }));
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    expect(await screen.findByText("Не удалось отрисовать страницу 2")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Повторить" }));
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(3));
  });

  it("destroys the document when the tab closes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    const view = open();
    expect(await screen.findByText("Страница 1 из 3")).toBeTruthy();
    view.unmount();
    expect(destroy).toHaveBeenCalled();
  });

  it("downloads through bb's save so the mobile app can take over", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByText("Скачать"));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith({ fileName: "deck.pdf", url: PDF_URL }));
  });
});

describe("PdfCanvasViewer: lifecycle and failure paths", () => {
  it("passes the plugin's absolute asset URLs to pdf.js", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await screen.findByText("Страница 1 из 3");
    const params = getDocument.mock.calls[0]![0];
    // Left to pdf.js: absolute URLs make it fetch from the worker, which keeps ICC colour on.
    expect(params).not.toHaveProperty("useWorkerFetch");
    expect(params.cMapPacked).toBe(true);
    const prefix = `${window.location.origin}/api/v1/plugins/pdf-canvas-viewer/http/asset?v=6.5.438&f=`;
    expect(params).toMatchObject({
      wasmUrl: `${prefix}wasm/`,
      cMapUrl: `${prefix}cmaps/`,
      standardFontDataUrl: `${prefix}standard_fonts/`,
      iccUrl: `${prefix}iccs/`,
    });
  });

  it("aborts the download when the tab closes during loading and stays quiet", async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal!;
      return new Promise<Response>(() => {});
    }));
    const view = open();
    await waitFor(() => expect(signal).toBeDefined());
    view.unmount();
    expect(signal!.aborted).toBe(true);
    expect(getDocument).not.toHaveBeenCalled();
  });

  it("cancels a page render when the page leaves the screen mid-render", async () => {
    let finish!: () => void;
    const cancel = vi.fn(() => finish());
    pages = [fakePage(960, 540)];
    pages[0]!.render.mockImplementationOnce(() => ({
      promise: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      cancel,
    }));
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(pages[0]!.render).toHaveBeenCalledTimes(1));
    setVisible(1, false, false);
    expect(cancel).toHaveBeenCalled();
    await act(async () => {});
    expect(document.querySelectorAll("canvas").length).toBe(0);
    expect(document.querySelector('[data-page-number="1"]')!.getAttribute("data-page-status")).toBe("idle");
  });

  it("spins only for pages about to be drawn", async () => {
    pages = [fakePage(960, 540), fakePage(960, 540)];
    pages[0]!.render.mockImplementation(() => ({ promise: new Promise<void>(() => {}), cancel: vi.fn() }));
    pages[1]!.render.mockImplementation(() => ({ promise: new Promise<void>(() => {}), cancel: vi.fn() }));
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await screen.findByText("Страница 1 из 2");
    await waitFor(() => expect(observed.get(document.querySelector('[data-page-number="2"]')!)?.size).toBe(2));
    setVisible(2, false, true);
    const spinners = (n: number) =>
      document.querySelector(`[data-page-number="${n}"]`)!.querySelectorAll(".animate-spin").length;
    expect(spinners(1)).toBe(1);
    expect(spinners(2)).toBe(0);
  });

  it("reports a document without pages", async () => {
    pages = [];
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    expect(await screen.findByText("Не удалось открыть PDF: в документе нет страниц")).toBeTruthy();
  });

  it("falls back to a plain download link when bb's save is unavailable", async () => {
    saveFile.mockImplementationOnce(() => {
      throw new Error("not available");
    });
    const clicks: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push(`${this.getAttribute("href")}|${this.download}`);
    });
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByText("Скачать"));
    await waitFor(() => expect(clicks).toEqual([`${PDF_URL}|deck.pdf`]));
    click.mockRestore();
  });
});

describe("describeError", () => {
  const named = (name: string, message = "") => Object.assign(new Error(message), { name });
  it("words pdf.js and network failures for the user", () => {
    expect(describeError(named("PasswordException", "No password given"))).toBe("файл защищён паролем — скачайте его");
    expect(describeError(named("InvalidPDFException", "Invalid PDF structure."))).toBe("файл повреждён или это не PDF");
    expect(describeError(new TypeError("Failed to fetch"))).toBe("нет связи с сервером");
    expect(describeError(new TypeError("Load failed"))).toBe("нет связи с сервером");
    expect(describeError(new Error("something else"))).toBe("something else");
    expect(describeError("plain")).toBe("plain");
  });
});

describe("PdfCanvasViewer: real pdf.js failure shapes", () => {
  it("treats pdf.js's RenderingCancelledException as a cancel, not an error", async () => {
    pages = [fakePage(960, 540)];
    pages[0]!.render.mockImplementationOnce(() => {
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((_resolve, settle) => {
        reject = settle;
      });
      return {
        promise,
        cancel: vi.fn(() => reject(Object.assign(new Error("Rendering cancelled, page 1"), { name: "RenderingCancelledException" }))),
      };
    });
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(pages[0]!.render).toHaveBeenCalledTimes(1));
    setVisible(1, false, false);
    await act(async () => {});
    expect(screen.queryByText(/Не удалось отрисовать/u)).toBeNull();
    expect(document.querySelector('[data-page-number="1"]')!.getAttribute("data-page-status")).toBe("idle");
  });

  it("draws only pages near the screen; off-screen ones wait with a static number", async () => {
    initiallyVisible = (element) => element.getAttribute("data-page-number") === "1";
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(1));
    expect(pages[1]!.render).not.toHaveBeenCalled();
    expect(pages[2]!.render).not.toHaveBeenCalled();
    expect(document.querySelector('[data-page-number="3"]')!.querySelectorAll(".animate-spin").length).toBe(0);
    setVisible(3, true, true);
    await waitFor(() => expect(pages[2]!.render).toHaveBeenCalledTimes(1));
    expect(pages[1]!.render).not.toHaveBeenCalled();
  });

  it("redraws at a width it previously drew after a failed render at another width", async () => {
    pages = [fakePage(960, 540)];
    let width = 400;
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
    const resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(1));
    pages[0]!.render.mockImplementationOnce(() => ({ promise: Promise.reject(new Error("out of memory")), cancel: vi.fn() }));
    width = 500;
    await act(async () => {
      for (const callback of resizeCallbacks) callback();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(await screen.findByText("Не удалось отрисовать страницу 1")).toBeTruthy();
    width = 400;
    await act(async () => {
      for (const callback of resizeCallbacks) callback();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await waitFor(() => expect(document.querySelector('[data-page-number="1"]')!.getAttribute("data-page-status")).toBe("rendered"));
    expect(pages[0]!.render).toHaveBeenCalledTimes(3);
  });
});

describe("PdfCanvasViewer: fullscreen and fitting slides", () => {
  function stubFullscreenApi() {
    let element: Element | null = null;
    const request = vi.fn(async () => {
      element = document.documentElement;
    });
    const exit = vi.fn(async () => {
      element = null;
    });
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => element });
    Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: request });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
    return {
      request,
      exit,
      leaveFromOutside() {
        element = null;
        act(() => {
          document.dispatchEvent(new Event("fullscreenchange"));
        });
      },
    };
  }

  afterEach(() => {
    for (const key of ["fullscreenEnabled", "fullscreenElement", "exitFullscreen"]) Reflect.deleteProperty(document, key);
    Reflect.deleteProperty(document.documentElement, "requestFullscreen");
    Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  it("covers the whole bb app and asks the browser for fullscreen", async () => {
    const api = stubFullscreenApi();
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    const overlay = document.body.querySelector<HTMLElement>(":scope > [data-pdf-canvas-fullscreen]")!;
    expect(overlay).toBeTruthy();
    // Scoped plugin CSS only applies under the plugin's own root attribute.
    expect(overlay.getAttribute("data-bb-plugin")).toBe("pdf-canvas-viewer");
    expect(overlay.getAttribute("role")).toBe("dialog");
    expect(overlay.getAttribute("aria-modal")).toBe("true");
    expect(overlay.querySelector("[data-pdf-canvas-viewer]")).toBeTruthy();
    // Focus follows the toggle to the other side of the portal.
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Выйти из полноэкранного режима"),
    );
    // The page observers are bound to the pages inside the overlay.
    const overlayPage = overlay.querySelector('[data-page-number="1"]')!;
    await waitFor(() => expect(observed.get(overlayPage)?.size).toBe(2));
    expect(api.request).toHaveBeenCalledWith({ navigationUI: "hide" });
    expect(screen.getByText("Открыто на весь экран")).toBeTruthy();
    await waitFor(() => expect(overlay.querySelectorAll('[data-page-status="rendered"]').length).toBe(3));

    fireEvent.click(screen.getByRole("button", { name: "Выйти из полноэкранного режима" }));
    expect(document.querySelector("[data-pdf-canvas-fullscreen]")).toBeNull();
    expect(api.exit).toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("На весь экран"));
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(3));
  });

  it("leaves fullscreen when the browser does (Android back, Esc)", async () => {
    const api = stubFullscreenApi();
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    await waitFor(() => expect(api.request).toHaveBeenCalled());
    api.leaveFromOutside();
    expect(document.querySelector("[data-pdf-canvas-fullscreen]")).toBeNull();
  });

  it("still goes fullscreen inside a WebView without the Fullscreen API, and Esc closes only it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    const bbShortcut = vi.fn();
    document.addEventListener("keydown", bbShortcut);
    open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    expect(document.querySelector("[data-pdf-canvas-fullscreen]")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(document.querySelector("[data-pdf-canvas-fullscreen]")).toBeNull();
    expect(bbShortcut).not.toHaveBeenCalled();
    document.removeEventListener("keydown", bbShortcut);
  });

  it("undoes a browser fullscreen that lands after the user already left", async () => {
    const api = stubFullscreenApi();
    let land!: () => void;
    api.request.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          land = () => {
            Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => document.documentElement });
            resolve();
          };
        }),
    );
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    fireEvent.click(screen.getByRole("button", { name: "Выйти из полноэкранного режима" }));
    expect(api.exit).not.toHaveBeenCalled(); // nothing to exit yet
    await act(async () => {
      land();
    });
    expect(api.exit).toHaveBeenCalledTimes(1);
  });

  it("leaves browser fullscreen when the tab closes while fullscreen", async () => {
    const api = stubFullscreenApi();
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    const view = open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    await waitFor(() => expect(document.fullscreenElement).not.toBeNull());
    view.unmount();
    expect(api.exit).toHaveBeenCalled();
  });

  it("copes with engines whose requestFullscreen returns nothing", async () => {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
    Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: () => undefined });
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    fireEvent.click(await screen.findByRole("button", { name: "На весь экран" }));
    expect(document.querySelector("[data-pdf-canvas-fullscreen]")).toBeTruthy();
  });

  it("fits a landscape slide into the visible height and leaves portrait pages full width", async () => {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 330 });
    vi.stubGlobal("fetch", vi.fn(async () => pdfResponse()));
    open();
    await waitFor(() => expect(document.querySelectorAll('[data-page-status="rendered"]').length).toBe(3));
    const slide = document.querySelector<HTMLElement>('[data-page-number="1"]')!;
    expect(slide.style.width).toBe("586px"); // 330 / (540 / 960)
    expect(slide.style.height).toBe("330px");
    const portrait = document.querySelector<HTMLElement>('[data-page-number="3"]')!;
    expect(portrait.style.width).toBe("");
    expect(portrait.style.paddingBottom).toMatch(/^141\.5/u);
    // The canvas follows the fitted width (DPR 3 capped at 2).
    expect(document.querySelector('[data-page-number="1"] canvas')!.getAttribute("width")).toBe("1172");
  });
});
