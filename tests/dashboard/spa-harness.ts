// The fake EventSource follows the HTML standard: a dropped or refused
// connection leaves `readyState === CONNECTING` while the browser retries;
// CLOSED happens only on a failed handshake or an explicit `close()`.
// @see https://html.spec.whatwg.org/multipage/server-sent-events.html#sse-processing-model

import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

let bundle = "";
let bundling: Promise<void> | null = null;

// Call from each suite's `beforeAll`; `mount` throws if it has not completed.
export function prepareSpaBundle(): Promise<void> {
  bundling ??= build({
    // `fileURLToPath`, not `URL.pathname`: a file URL keeps its percent-encoding,
    // so a checkout path with a space would name no file.
    entryPoints: [fileURLToPath(new URL("../../src/dashboard/spa/main.ts", import.meta.url))],
    tsconfig: fileURLToPath(new URL("../../src/dashboard/spa/tsconfig.json", import.meta.url)),
    bundle: true,
    // IIFE (not the shipped ESM) purely so `runInNewContext` can evaluate it:
    // esbuild inlines the same module graph either way.
    format: "iife",
    target: "es2022",
    write: false,
    logLevel: "silent",
  }).then((result) => {
    const first = result.outputFiles[0];
    if (first === undefined) throw new Error("esbuild produced no output for the SPA bundle");
    bundle = first.text;
  });
  return bundling;
}

export class FakeElement {
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string> = {};
  /** Read by the header's pulse to force a reflow; the value is irrelevant. */
  readonly offsetWidth = 0;
  private readonly attrs = new Map<string, string>();
  private text = "";
  innerHTML = "";

  constructor(readonly tagName: string) {}

  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(value: string) {
    this.attrs.set("class", value);
  }
  get textContent(): string {
    return this.text;
  }
  set textContent(value: string) {
    this.text = value;
    this.children.length = 0;
  }
  get firstChild(): FakeElement | null {
    return this.children[0] ?? null;
  }
  get classList(): { add(...c: string[]): void; remove(...c: string[]): void } {
    const classes = (): Set<string> =>
      new Set(this.className.split(/\s+/).filter((c) => c.length > 0));
    return {
      add: (...names) => {
        const set = classes();
        for (const name of names) set.add(name);
        this.className = [...set].join(" ");
      },
      remove: (...names) => {
        const set = classes();
        for (const name of names) set.delete(name);
        this.className = [...set].join(" ");
      },
    };
  }
  append(...kids: (FakeElement | string)[]): void {
    for (const kid of kids) {
      if (typeof kid === "string") {
        const node = new FakeElement("#text");
        node.textContent = kid;
        this.children.push(node);
      } else this.children.push(kid);
    }
  }
  insertBefore(node: FakeElement, ref: FakeElement | null): FakeElement {
    const at = ref === null ? -1 : this.children.indexOf(ref);
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
    return node;
  }
  removeChild(child: FakeElement): FakeElement {
    const at = this.children.indexOf(child);
    if (at >= 0) this.children.splice(at, 1);
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  // innerHTML is not parsed, so a query over rendered markup finds nothing here.
  querySelectorAll(_selector: string): FakeElement[] {
    return [];
  }
  querySelector(_selector: string): FakeElement | null {
    return null;
  }
  closest(_selector: string): FakeElement | null {
    return null;
  }
}

export function walk(node: FakeElement): FakeElement[] {
  return [node, ...node.children.flatMap(walk)];
}

export function byClass(root: FakeElement, cls: string): FakeElement[] {
  return walk(root).filter((n) => n.className.split(/\s+/).includes(cls));
}

export function textOf(node: FakeElement): string {
  return node.children.length === 0 ? node.textContent : node.children.map(textOf).join("");
}

export function writtenHtml(root: FakeElement): string {
  return walk(root)
    .map((n) => n.innerHTML)
    .join("\n");
}

export const RETRYING = 0; // network error → the browser is re-establishing, on its own
export const GAVE_UP = 2; // failed handshake, or our own close()

export interface FakeSource {
  readonly url: string;
  readyState: number;
  closed: boolean;
  listeners: Map<string, ((e: unknown) => void)[]>;
}

export interface Mounted {
  root: FakeElement;
  body: FakeElement;
  // Run-event streams only (`/v1/events?since=`). The detail view also opens a
  // screencast stream, which is no fold input, so it is kept in `screencasts`.
  sources: FakeSource[];
  screencasts: FakeSource[];
  source(): FakeSource;
  /** Fetches the SPA issued that are NOT the screencast pane's own probe. */
  polls(): string[];
  emitFrame(frame: Record<string, unknown>): void;
  failScreencast(readyState: number): void;
  emit(event: Record<string, unknown>): void;
  emitRaw(data: string): void;
  fail(readyState: number): void;
  open(): void;
  // Sets the hash and fires `hashchange`, the only way to reach a view's teardown.
  navigate(hash: string): void;
  advance(ms: number): void;
  flush(): Promise<void>;
  requested: string[];
}

export interface MountOptions {
  hash?: string;
  /** url → JSON `data` payload, a {@link RawResponse} for a bare status, or a
   *  thrown Error for a failed fetch. */
  routes?: Record<string, unknown>;
}

export class RawResponse {
  readonly ok: boolean;
  readonly body = null;
  constructor(readonly status: number) {
    this.ok = status >= 200 && status < 300;
  }
  async json(): Promise<unknown> {
    return {};
  }
}

export function mount(opts: MountOptions = {}): Mounted {
  if (bundle === "") throw new Error("call prepareSpaBundle() in beforeAll before mount()");
  const routes = opts.routes ?? {};
  const body = new FakeElement("body");
  const root = new FakeElement("div");
  const sources: FakeSource[] = [];
  const requested: string[] = [];

  class EventSourceStub implements FakeSource {
    static readonly CONNECTING = RETRYING;
    static readonly OPEN = 1;
    static readonly CLOSED = GAVE_UP;
    readyState = EventSourceStub.CONNECTING;
    closed = false;
    listeners = new Map<string, ((e: unknown) => void)[]>();
    constructor(readonly url: string) {
      sources.push(this);
    }
    addEventListener(type: string, fn: (e: unknown) => void): void {
      const bucket = this.listeners.get(type) ?? [];
      bucket.push(fn);
      this.listeners.set(type, bucket);
    }
    close(): void {
      this.closed = true;
      this.readyState = EventSourceStub.CLOSED;
    }
  }

  let now = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; every: number | null; fn: () => void }>();
  const setTimer = (fn: () => void, delay: number, every: boolean): number => {
    const id = nextTimerId++;
    timers.set(id, { at: now + delay, every: every ? delay : null, fn });
    return id;
  };
  const advance = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      const [id, timer] = due;
      now = timer.at;
      if (timer.every === null) timers.delete(id);
      else timer.at = now + timer.every;
      timer.fn();
    }
    now = until;
  };

  const fetchStub = async (url: string): Promise<unknown> => {
    requested.push(url);
    // A Promise route is a response held in flight until the test settles it.
    const route = routes[url];
    const hit = route instanceof Promise ? await route : route;
    if (hit instanceof RawResponse) return hit;
    if (hit === undefined) {
      return {
        ok: false,
        status: 404,
        statusText: "Not Found",
        json: async () => ({ ok: false, error: { code: "NOT_FOUND", message: `no route ${url}` } }),
      };
    }
    if (hit instanceof Error) throw hit;
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ ok: true, data: hit }),
    };
  };

  const hashListeners: (() => void)[] = [];
  const windowStub = {
    location: { hash: opts.hash ?? "#/" },
    // On the virtual clock an animation frame is the next timer tick.
    requestAnimationFrame: (fn: () => void) => setTimer(fn, 16, false),
    cancelAnimationFrame: (id: number) => {
      timers.delete(id);
    },
    // Turns off the pane's per-frame console tracing.
    localStorage: { bddDashboardQuiet: "1" },
    setTimeout: (fn: () => void, delay: number) => setTimer(fn, delay, false),
    setInterval: (fn: () => void, delay: number) => setTimer(fn, delay, true),
    clearInterval: (id: number) => {
      timers.delete(id);
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    addEventListener: (type: string, fn: () => void) => {
      if (type === "hashchange") hashListeners.push(fn);
    },
  };

  runInNewContext(bundle, {
    document: {
      body,
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (data: string) => {
        const node = new FakeElement("#text");
        node.textContent = data;
        return node;
      },
      getElementById: (id: string) => (id === "app" ? root : null),
    },
    window: windowStub,
    EventSource: EventSourceStub,
    fetch: fetchStub,
    console,
  });

  const isScreencast = (url: string): boolean => url.includes("/_screencast");
  const runSources = (): FakeSource[] => sources.filter((s) => !isScreencast(s.url));
  const latest = (): FakeSource => {
    const source = runSources().at(-1);
    if (source === undefined) throw new Error("the SPA never opened a run-event EventSource");
    return source;
  };
  const fire = (type: string, payload: unknown): void => {
    for (const fn of latest().listeners.get(type) ?? []) fn(payload);
  };

  return {
    root,
    body,
    // Getters, not snapshots: every cell reads these AFTER driving the page.
    get sources(): FakeSource[] {
      return runSources();
    },
    get screencasts(): FakeSource[] {
      return sources.filter((s) => isScreencast(s.url));
    },
    requested,
    polls: () => requested.filter((url) => !isScreencast(url)),
    source: latest,
    emitFrame: (frame) => {
      const source = sources.filter((s) => isScreencast(s.url)).at(-1);
      if (source === undefined) throw new Error("the SPA never opened a screencast stream");
      source.readyState = EventSourceStub.OPEN;
      for (const fn of source.listeners.get("frame") ?? []) fn({ data: JSON.stringify(frame) });
    },
    failScreencast: (readyState) => {
      const source = sources.filter((s) => isScreencast(s.url)).at(-1);
      if (source === undefined) throw new Error("the SPA never opened a screencast stream");
      source.readyState = readyState;
      for (const fn of source.listeners.get("error") ?? []) fn({});
    },
    emit: (event) => {
      latest().readyState = EventSourceStub.OPEN;
      fire("message", { data: JSON.stringify(event) });
    },
    emitRaw: (data) => {
      latest().readyState = EventSourceStub.OPEN;
      fire("message", { data });
    },
    fail: (readyState) => {
      latest().readyState = readyState;
      fire("error", {});
    },
    open: () => {
      latest().readyState = EventSourceStub.OPEN;
      fire("open", {});
    },
    navigate: (hash) => {
      windowStub.location.hash = hash;
      for (const fn of [...hashListeners]) fn();
    },
    advance,
    flush: async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}
