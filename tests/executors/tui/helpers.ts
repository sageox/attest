import { fileURLToPath } from "node:url";
import { beforeEach, vi } from "vitest";
import { createTuiExecutor } from "../../../src/executors/tui/executor.js";
import { loadNodePtyBackend } from "../../../src/executors/tui/pty/node-pty.js";
import type { TuiAction, TuiConfig } from "../../../src/executors/tui/schema.js";
import {
  type ExecutorContext,
  type InteractionExecutor,
  MissingSessionResourceError,
  type SessionResourceMap,
  type SessionResourceName,
  type SessionResources,
} from "../../../src/index.js";

// Every test drives a real PTY. Idle, a whole file takes a second or two; on
// a machine at load 50-250 a single spawn can take several, so these files
// get twice the root budget. Nothing waits on a timer: every wait is a
// condition, so a slow machine only stretches a test, never flips it.
vi.setConfig({ testTimeout: 120_000 });

export const NODE = process.execPath;

export const BACKENDS = ["node-pty", "script"] as const;
export type Backend = (typeof BACKENDS)[number];

// node-pty is optional: it ships prebuilt binaries for macOS and Windows, and
// the repo runs no dependency install scripts, so on Linux (CI) it does not
// load. Its suites then report as skipped with the reason, never as
// failures; script(1) runs everywhere.
const nodePtyMissing = await loadNodePtyBackend().then(
  () => undefined,
  (error: unknown) => (error instanceof Error ? error.message : String(error)),
);

/** Call first in a `describe.each(BACKENDS)` body: skips its tests where the backend cannot load. */
export function skipUnlessLoads(backend: Backend): void {
  beforeEach(({ skip }) => {
    if (backend === "node-pty" && nodePtyMissing !== undefined) {
      skip(`node-pty did not load: ${nodePtyMissing}`);
    }
  });
}

export function fixture(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

export const ctx = (): ExecutorContext => ({ signal: new AbortController().signal });

// A 1x1 PNG: the capturer only checks the signature and IHDR size.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

/**
 * Session resources as the Attest daemon hands them over, with an optional
 * browser whose renderer records the HTML it was asked to draw. The browser
 * mirrors the duck type the screen capturer reads (`dryRun`, `page.renderHtml`,
 * `evidence.write`), as the `cli-screen` tests build theirs.
 */
export function fakeResources(
  options: { browser?: boolean; renderFails?: boolean; env?: Record<string, string> } = {},
) {
  const rendered: string[] = [];
  const written: string[] = [];
  const browser = {
    kind: "browser" as const,
    dryRun: false,
    page: {
      renderHtml: async (html: string) => {
        rendered.push(html);
        if (options.renderFails) throw new Error("the render tab crashed");
        return PNG;
      },
    },
    evidence: {
      write: async (path: string) => {
        written.push(path);
        return "written" as const;
      },
    },
  };
  const resources: SessionResources = {
    require<N extends SessionResourceName>(name: N): SessionResourceMap[N] {
      if (name === "browser" && options.browser) return browser as unknown as SessionResourceMap[N];
      throw new MissingSessionResourceError(name);
    },
    env: options.env ?? {},
  };
  return { resources, rendered, written };
}

const live: InteractionExecutor<TuiAction>[] = [];

/** An executor whose programs are all killed by `disposeAll` (call it in afterEach). */
export async function executor(
  backend: Backend,
  options: {
    browser?: boolean;
    renderFails?: boolean;
    env?: Record<string, string>;
    config?: Partial<TuiConfig>;
  } = {},
) {
  const { resources, rendered, written } = fakeResources(options);
  const exec = await createTuiExecutor(
    {
      defaultColumns: 80,
      defaultRows: 12,
      // Generous for a machine at load 100+; every wait is a condition, so
      // this only bounds how long a broken test takes to fail.
      defaultTimeoutMs: 60_000,
      maxSessions: 4,
      backend,
      ...options.config,
    },
    resources,
  );
  live.push(exec);
  return { exec, rendered, written };
}

export async function disposeAll(): Promise<void> {
  await Promise.all(live.splice(0).map((exec) => exec.dispose?.()));
}

/** Whether a pid still exists (a zombie counts: it has not been reaped yet). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
