import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";

const VIEWER_JS_PATH = new URL("../src/viewer/page/viewer.js", import.meta.url);
const LAUNCH_ID = "0123456789abcdef0123456789abcdef";

interface FakeSocket {
  url: string;
  readyState: number;
  closeCalls: number[];
  emitClose(code: number): void;
}

interface FakeRfb {
  socket: FakeSocket;
  disconnected: boolean;
  emitConnect(): void;
}

interface ViewerHarness {
  sockets: FakeSocket[];
  rfbs: FakeRfb[];
  setVisibility(state: "visible" | "hidden"): void;
  dispatchPageHide(): void;
  click(id: string): void;
  status(): string;
  cleanup(): void;
}

function createFakeElement() {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  return {
    textContent: "",
    title: "",
    hidden: false,
    dataset: {} as Record<string, string>,
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    click() {
      for (const fn of listeners.get("click") ?? []) {
        fn({ preventDefault() {}, stopPropagation() {} });
      }
    },
  };
}

function bootViewer(initialVisibility: "visible" | "hidden" = "visible"): ViewerHarness {
  const source = fs
    .readFileSync(VIEWER_JS_PATH, "utf8")
    .replace(/^import\s+RFB\s+from\s+"[^"]+";\s*$/m, "")
    .replace(/^import\s+\{\s*encodings\s*\}\s+from\s+"[^"]+";\s*$/m, "");

  const elements = new Map<string, ReturnType<typeof createFakeElement>>();
  for (const id of [
    "label",
    "label-title",
    "label-id",
    "restore",
    "restore-title",
    "caption",
    "caption-title",
    "caption-id",
    "status-text",
    "screen",
    "toolbar",
    "shield",
    "collapse",
    "hide",
  ]) {
    elements.set(id, createFakeElement());
  }

  const docListeners = new Map<string, Array<() => void>>();
  const winListeners = new Map<string, Array<() => void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sockets: FakeSocket[] = [];
  const rfbs: FakeRfb[] = [];
  const storage = new Map<string, string>();
  let visibilityState: "visible" | "hidden" = initialVisibility;

  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = MockWebSocket.OPEN;
    closeCalls: number[] = [];
    private readonly listeners = new Map<string, Array<(event: { code: number }) => void>>();

    constructor(public readonly url: string) {
      sockets.push(this);
    }

    addEventListener(type: string, fn: (event: { code: number }) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    close(code = 1000) {
      this.closeCalls.push(code);
      this.readyState = MockWebSocket.CLOSED;
      this.emitClose(code);
    }

    emitClose(code: number) {
      this.readyState = MockWebSocket.CLOSED;
      for (const fn of this.listeners.get("close") ?? []) {
        fn({ code });
      }
    }
  }

  class MockRfb {
    static messages = {
      clientEncodings(_sock: unknown, list: number[]) {
        return list;
      },
    };
    disconnected = false;
    private readonly listeners = new Map<string, Array<() => void>>();

    constructor(_target: unknown, public readonly socket: FakeSocket) {
      rfbs.push(this);
    }

    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }

    disconnect() {
      this.disconnected = true;
    }

    emitConnect() {
      for (const fn of this.listeners.get("connect") ?? []) {
        fn();
      }
    }
  }

  const fakeDocument = {
    title: "",
    body: { dataset: {} as Record<string, string> },
    get visibilityState() {
      return visibilityState;
    },
    getElementById(id: string) {
      const el = elements.get(id);
      if (el === undefined) throw new Error(`unexpected element id: ${id}`);
      return el;
    },
    addEventListener(type: string, fn: () => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const fakeWindow = {
    resizeTo: vi.fn(),
    addEventListener(type: string, fn: () => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
  };

  const fakeFetch = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ title: "Desk", applied: true }),
  }));

  const trackedSetTimeout = (fn: () => void, ms?: number) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn();
    }, ms);
    timers.add(id);
    return id;
  };
  const trackedClearTimeout = (id: ReturnType<typeof setTimeout> | undefined) => {
    if (id !== undefined) {
      timers.delete(id);
      clearTimeout(id);
    }
  };

  const runner = new Function(
    "RFB",
    "encodings",
    "document",
    "window",
    "location",
    "history",
    "sessionStorage",
    "screen",
    "WebSocket",
    "fetch",
    "setTimeout",
    "clearTimeout",
    source,
  );

  runner(
    MockRfb,
    { pseudoEncodingCursor: -239, pseudoEncodingVMwareCursor: 0x574d5664 },
    fakeDocument,
    fakeWindow,
    {
      pathname: `/viewer/${LAUNCH_ID}`,
      search: "",
      hash: "#token=test-token&label=desk-1&title=Demo",
      host: "127.0.0.1:43210",
    },
    { replaceState() {} },
    {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
    },
    { availWidth: 1920, availHeight: 1080 },
    MockWebSocket,
    fakeFetch,
    trackedSetTimeout,
    trackedClearTimeout,
  );

  return {
    sockets,
    rfbs,
    setVisibility(next) {
      visibilityState = next;
      for (const fn of docListeners.get("visibilitychange") ?? []) {
        fn();
      }
    },
    dispatchPageHide() {
      for (const fn of winListeners.get("pagehide") ?? []) {
        fn();
      }
    },
    click(id) {
      elements.get(id)?.click();
    },
    status() {
      return fakeDocument.body.dataset.status ?? "";
    },
    cleanup() {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}

describe("viewer page visibility pause (#227)", () => {
  it("disconnects and closes the WebSocket when hidden and reconnects immediately when visible", () => {
    const viewer = bootViewer("visible");
    try {
      expect(viewer.sockets).toHaveLength(1);
      viewer.rfbs[0]!.emitConnect();
      expect(viewer.status()).toBe("live");

      // Window moves to a special workspace / is minimized.
      viewer.setVisibility("hidden");
      expect(viewer.rfbs[0]!.disconnected).toBe(true);
      expect(viewer.sockets[0]!.closeCalls).toEqual([1000]);
      expect(viewer.sockets).toHaveLength(1);

      // Window becomes visible again: reconnects immediately for a fresh frame.
      viewer.setVisibility("visible");
      expect(viewer.sockets).toHaveLength(2);
      expect(viewer.status()).toBe("reconnecting");
      viewer.rfbs[1]!.emitConnect();
      expect(viewer.status()).toBe("live");
    } finally {
      viewer.cleanup();
    }
  });

  it("defers initial WebSocket connection when launched hidden until visible", () => {
    const viewer = bootViewer("hidden");
    try {
      expect(viewer.sockets).toHaveLength(0);
      viewer.setVisibility("visible");
      expect(viewer.sockets).toHaveLength(1);
      expect(viewer.status()).toBe("connecting");
    } finally {
      viewer.cleanup();
    }
  });

  it("keeps streaming paused if manually hidden even when visibility returns to visible", () => {
    const viewer = bootViewer("visible");
    try {
      expect(viewer.sockets).toHaveLength(1);
      viewer.click("hide");
      expect(viewer.rfbs[0]!.disconnected).toBe(true);

      viewer.setVisibility("hidden");
      viewer.setVisibility("visible");
      expect(viewer.sockets).toHaveLength(1);

      // Restoring from manual hide resumes once visible.
      viewer.click("restore");
      expect(viewer.sockets).toHaveLength(2);
    } finally {
      viewer.cleanup();
    }
  });

  it("does not reconnect on visibility change after the session ended", () => {
    const viewer = bootViewer("visible");
    try {
      expect(viewer.sockets).toHaveLength(1);
      viewer.sockets[0]!.emitClose(4003);
      expect(viewer.status()).toBe("ended");

      viewer.setVisibility("hidden");
      viewer.setVisibility("visible");
      expect(viewer.sockets).toHaveLength(1);
      expect(viewer.status()).toBe("ended");
    } finally {
      viewer.cleanup();
    }
  });

  it("stops the WebSocket cleanly on pagehide", () => {
    const viewer = bootViewer("visible");
    try {
      expect(viewer.sockets).toHaveLength(1);
      viewer.dispatchPageHide();
      expect(viewer.rfbs[0]!.disconnected).toBe(true);
      expect(viewer.sockets[0]!.closeCalls).toEqual([1000]);
    } finally {
      viewer.cleanup();
    }
  });
});
