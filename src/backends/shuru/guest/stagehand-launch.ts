import type { z } from "zod";
import type { BrowserCookies } from "../../../runtime/browser-cookies.js";
import { createDialogRecorder } from "./browser-dialogs.js";
import { setBrowserInputFile } from "./browser-file-selection.js";
import type { InteractionPage } from "./browser-interaction.js";
import { pressBrowserKey } from "./browser-key-press.js";
import { createBrowserLog } from "./browser-log.js";
/**
 * Guest-only. Stagehand is imported dynamically inside the launch function:
 * its closure is staged only for a real-browser session (staging.ts
 * `realBrowser`), so a static import would break every other session at
 * daemon boot.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Type-only: Stagehand's runtime must be imported dynamically (see above).
import type { ActOptions, V3Options } from "@browserbasehq/stagehand";

import {
  DEFAULT_DEVICE_PROFILE,
  DEVICE_PROFILES,
  type DeviceProfileName,
  deviceProfileNameSchema,
  resolveDeviceProfileName,
} from "../../../contracts/device-profile.js";
import type { ViewName } from "../../../contracts/inventory.js";
import type {
  ExecutorManifestEntry,
  ProjectBundleManifest,
} from "../../../contracts/project-bundle-manifest.js";
import { type RawActivity, createUseRecorder } from "../../../executors/web-controls.js";
import { COLOR_SCHEME_EXPRESSION, viewCommands } from "../../../executors/web-views.js";
// Sharing the type makes a Stagehand rename of the counters fail typecheck
// at the launch call instead of zeroing every usage record.
import type { StagehandTotalsSnapshot } from "../../../executors/web.js";
import { GUEST_FAKE_AUDIO_CAPTURE_PATH } from "../config.js";
import type { SessionDescriptor } from "../protocol.js";
import { type DocumentWatch, createDocumentWatch } from "./document-watch.js";
import { type NetworkRecorder, createNetworkRecorder } from "./network-capture.js";
import { type ResponseMatch, type ResponseWatch, createResponseWatch } from "./response-watch.js";

/** The image's Chromium (ADR-006: baked into attest-base via Debian apt). */
const CHROMIUM_EXECUTABLE = "/usr/bin/chromium";

/** Linux kernel IPv6 address flags file; absent outside a Linux guest. */
const PROC_IF_INET6 = "/proc/net/if_inet6";

/** IFA_F_TENTATIVE — the address is still in duplicate-address detection. */
const IFA_F_TENTATIVE = 0x40;

/**
 * Fixed, not per-launch: the guest's /tmp is a per-VM tmpfs and the daemon
 * builds its browser once per session.
 */
const CHROMIUM_INSECURE_ORIGIN_PROFILE_DIR = "/tmp/attest-chromium-insecure-origin";

/** Where the image's Chromium (Debian's build) reads managed policy. */
export const CHROMIUM_MANAGED_POLICY_DIR = "/etc/chromium/policies/managed";

/**
 * Makes Chromium's certificate warning final. Without it a model-driven `act`
 * could click through the warning a secret-bound host produces, adding an
 * exception that hands pages the bound secret. Chromium has no launch flag
 * for this, only managed policy. A failed write throws and fails the launch.
 */
export function forbidCertificateOverride(dir: string = CHROMIUM_MANAGED_POLICY_DIR): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "attest-certificate-errors.json"),
    `${JSON.stringify({ SSLErrorOverrideAllowed: false })}\n`,
  );
}

/**
 * Exported so tests assert the array the guest launches with.
 *  - `--no-sandbox --disable-setuid-sandbox`: no user namespaces in the guest.
 *  - `--disable-dev-shm-usage`: mandatory. Shuru guests have no /dev/shm and
 *    Chromium aborts without it.
 *  - `--use-fake-device-for-media-stream`: without it headless Chromium has no
 *    audio input and `getUserMedia({audio})` rejects.
 *  - `--use-fake-ui-for-media-stream`: grants the media permission prompt,
 *    which nothing can answer in a headless guest.
 *  - `--use-file-for-fake-audio-capture=<wav>`, iff the host mounted one:
 *    Chromium's default 440 Hz tone transcribes to nothing. Chromium loops
 *    the file.
 *  - A `device` adds the profile's input and identity flags; see
 *    {@link deviceProfileArgs}.
 *  - No certificate flag of any kind. Shuru's proxy presents its own
 *    certificate for hosts a secret is bound to, and Chromium refusing it is
 *    what keeps a page from using a bound secret. Node-side callers trust the
 *    proxy through `NODE_EXTRA_CA_CERTS`. Adding `--ignore-certificate-errors*`
 *    here hands pages the bound secrets.
 */
export function chromiumLaunchArgs(
  baseUrl: string | undefined,
  fakeAudioCaptureFile?: string,
  device?: DeviceProfileName,
): string[] {
  return [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    ...(fakeAudioCaptureFile !== undefined
      ? [`--use-file-for-fake-audio-capture=${fakeAudioCaptureFile}`]
      : []),
    ...insecureOriginAsSecureArgs(baseUrl),
    ...(device !== undefined ? deviceProfileArgs(device) : []),
  ];
}

/**
 * The launch-time half of a device profile. Flags, not per-page CDP, so a popup
 * or a second tab presents as the same device as the scenario page.
 *
 *  - `--user-agent`: the request header and `navigator.userAgent` agree from
 *    the first request, which a CDP override applied after launch would not
 *    guarantee.
 *  - `--blink-settings` input types: the `pointer`/`hover` media features.
 *    The microVM's headless Chromium has no input device and reports
 *    `pointer: none, hover: none`, which no CDP command changes. Values are
 *    Blink's bit flags (HoverType none=1 hover=2; PointerType none=1 coarse=2
 *    fine=4); a phone's primary input cannot hover.
 *  - `--touch-events=enabled`: exposes the touch event interface; the touch
 *    points themselves come from {@link applyDeviceEmulation}.
 */
export function deviceProfileArgs(name: DeviceProfileName): string[] {
  const profile = DEVICE_PROFILES[name];
  const hover = profile.pointer === "fine" ? 2 : 1;
  const pointer = profile.pointer === "fine" ? 4 : 2;
  return [
    `--user-agent=${profile.userAgent}`,
    `--blink-settings=primaryHoverType=${hover},availableHoverTypes=${hover},primaryPointerType=${pointer},availablePointerTypes=${pointer}`,
    ...(profile.touch ? ["--touch-events=enabled"] : []),
  ];
}

/** The page-level half: what Chromium takes only as CDP emulation. */
export async function applyDeviceEmulation(
  page: { sendCDP<T = unknown>(method: string, params?: object): Promise<T> },
  name: DeviceProfileName,
): Promise<void> {
  const profile = DEVICE_PROFILES[name];
  // Stagehand already sizes the page from the launch viewport, but without
  // `mobile` the page keeps desktop layout: `<meta name=viewport>` is ignored.
  if (profile.mobile) {
    await page.sendCDP("Emulation.setDeviceMetricsOverride", {
      ...profile.viewport,
      deviceScaleFactor: 1,
      mobile: true,
    });
  }
  if (profile.touch) {
    await page.sendCDP("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  }
}

/**
 * Gated on existence because Chromium does not refuse the flag for a file it
 * cannot read, so an unconditional flag would look applied and do nothing.
 * The host mounts the WAV at this fixed path only when the adapter config
 * names one (provider.ts).
 */
export function resolveFakeAudioCaptureFile(
  path: string = GUEST_FAKE_AUDIO_CAPTURE_PATH,
): string | undefined {
  return existsSync(path) ? path : undefined;
}

/**
 * Chromium treats only https:// and loopback as secure contexts, and omits
 * gated APIs elsewhere (`crypto.subtle` is `undefined`). A host-served app is
 * reached from the VM as `http://<lan-ip>:<port>` (ADR-005), so its origin is
 * marked secure.
 *
 * Scoped to the exact origin, port included, and to http:// only, so an HTTPS
 * app keeps full secure-context semantics. Absent or malformed input gets
 * nothing (ADR-004 D4).
 *
 * Chromium silently ignores the flag without `--user-data-dir` beside it.
 * Stagehand's chrome-launcher passes its own profile flag ahead of user args;
 * Chromium takes the last value.
 *
 * `--allow-running-insecure-content` is deliberately absent: it is
 * process-wide, so every HTTPS page in the session would lose mixed-content
 * protection, and Chrome 152 does not block mixed content on a
 * treated-as-secure `http:` document anyway.
 */
export function insecureOriginAsSecureArgs(baseUrl: string | undefined): string[] {
  if (baseUrl === undefined || baseUrl === "") return [];
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return [];
  }
  if (url.protocol !== "http:") return [];
  // Skip exactly what Chromium already treats as secure on plain HTTP:
  // `localhost` and its subdomains, 127/8 and `::1`. No wider: a skip on an
  // origin Chromium does not trust leaves the app without crypto.subtle.
  // WHATWG keeps the brackets on an IPv6 hostname and the trailing dot on a
  // name; an IPv4 literal re-serializes as a dotted quad, hence the anchored
  // regex.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  ) {
    return [];
  }
  return [
    `--unsafely-treat-insecure-origin-as-secure=${url.origin}`,
    `--user-data-dir=${CHROMIUM_INSECURE_ORIGIN_PROFILE_DIR}`,
  ];
}

/** Line shape: `addr ifindex prefixlen scope flags devname`, flags in hex. */
export function hasTentativeIpv6Address(procIfInet6: string): boolean {
  for (const line of procIfInet6.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const flags = fields[4];
    if (fields.length >= 6 && flags !== undefined && !Number.isNaN(Number.parseInt(flags, 16))) {
      if ((Number.parseInt(flags, 16) & IFA_F_TENTATIVE) !== 0) return true;
    }
  }
  return false;
}

/**
 * A freshly booted VM's IPv6 addresses sit `tentative` during
 * duplicate-address detection. Chromium's network watcher sees them settle as
 * a network change and in-flight requests die with ERR_NETWORK_CHANGED, so
 * poll until the flags clear before launch. A guest with no IPv6 or no procfs
 * returns immediately.
 */
async function awaitIpv6Settled(timeoutMs = 2_000, intervalMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let snapshot: string;
    try {
      snapshot = readFileSync(PROC_IF_INET6, "utf8");
    } catch {
      return;
    }
    if (!hasTentativeIpv6Address(snapshot)) return;
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export interface StagehandLaunchConfig {
  /**
   * Provider-prefixed Stagehand model string (`anthropic/claude-…`), or omitted
   * for deterministic-only web runs (`goto`, `click`, `fill`, `press`,
   * `waitFor`, `waitForURL`, `setInputFiles`, `inspect`). No apiKey beside it:
   * when set, the provider reads the env var where Shuru's `--secret` placed
   * the placeholder its proxy substitutes on the wire.
   */
  model?: string;
  headless: boolean;
  baseUrl?: string;
  /**
   * Render-only: Chromium exists to draw screens in its offline tab. Nothing
   * navigates, so the warm-up navigation and the live view are skipped, and
   * there is no app origin to mark secure (ADR-005 is unaffected: no channel
   * is opened).
   */
  renderOnly?: true;
  /**
   * The declared device, which is also `ctx.device`. Absent, the browser still
   * presents as {@link DEFAULT_DEVICE_PROFILE}; see {@link presentedDevice}.
   */
  device?: DeviceProfileName;
  /**
   * Record which controls the driver acts on and what its submits send (ADR-009
   * D5). Set only when the suite runs per device (`browser.runOn`): a run that
   * does not opt in gets no recorder, no binding and no injected script.
   */
  inventory?: true;
}

function unconfiguredModelMessage(action: "web.act" | "web.extract" | "web"): string {
  return [
    `${action} requires a configured \`model\` on the \`web\` executor, but none was declared.`,
    "Attest ships no default model on purpose (ADR-001): naming the provider is the project's call.",
    'remedy: declare a provider-prefixed model — `app.registerExecutor(webExecutor, { model: "anthropic/claude-sonnet-5" })` —',
    "with its API host in `session.allowHosts` and key name in `session.secretNames`,",
    "or use deterministic web actions (`goto`, `click`, `fill`, `press`, `waitFor`, `waitForURL`, `inspect`).",
  ].join(" ");
}

type StagehandLlmClient = NonNullable<V3Options["llmClient"]>;

/**
 * Passed to Stagehand when no `model` is configured so V3 skips its built-in
 * OpenAI default and env-key lookup without naming any provider (ADR-001).
 * `driverHandleFor` refuses `act`/`extract` before Stagehand reaches this
 * client; throwing here is defense-in-depth.
 */
function unconfiguredLlmClient(): StagehandLlmClient {
  const refuse = (): never => {
    throw new Error(unconfiguredModelMessage("web"));
  };
  return {
    type: "unconfigured",
    modelName: "unconfigured",
    hasVision: false,
    clientOptions: {},
    createChatCompletion: refuse,
  } as unknown as StagehandLlmClient;
}

/**
 * Undefined means the dry-run stub (ADR-002). A real launch needs both a
 * descriptor that asked for a real browser and a manifest that declares a web
 * executor; a render-only request needs neither web executor nor model.
 * Omitting `model` still launches Chromium for deterministic web
 * actions; a malformed non-string or empty `model` degrades to the stub so the
 * host refuses the mismatch via the hello handshake.
 */
export function resolveBrowserLaunchConfig(
  descriptor: Pick<SessionDescriptor, "browser" | "baseUrl" | "persona" | "device">,
  manifest: Pick<ProjectBundleManifest, "executors">,
): StagehandLaunchConfig | undefined {
  if (descriptor.browser === undefined) return undefined;
  // No model and no baseUrl: a render-only browser reaches nothing the
  // session did not already declare, whatever the web executor's config says.
  if (descriptor.browser.mode === "render") return { headless: true, renderOnly: true };
  const web: ExecutorManifestEntry | undefined = manifest.executors.find((e) => e.id === "web");
  if (web === undefined) return undefined;
  const rawModel = web.config.model;
  let model: string | undefined;
  if (rawModel !== undefined) {
    if (typeof rawModel !== "string" || rawModel.length === 0) return undefined;
    model = rawModel;
  }
  // Headless unless `browser.headless` is explicitly false.
  const browserConfig = web.config.browser;
  const headless = !(
    typeof browserConfig === "object" &&
    browserConfig !== null &&
    !Array.isArray(browserConfig) &&
    browserConfig.headless === false
  );
  const device = resolveSessionDevice(descriptor, manifest);
  const perDevice =
    typeof browserConfig === "object" &&
    browserConfig !== null &&
    !Array.isArray(browserConfig) &&
    Array.isArray(browserConfig.runOn) &&
    browserConfig.runOn.length > 0;
  return {
    ...(model !== undefined ? { model } : {}),
    headless,
    ...(descriptor.baseUrl !== undefined ? { baseUrl: descriptor.baseUrl } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(perDevice && device !== undefined ? { inventory: true as const } : {}),
  };
}

/**
 * The profile this session's browser presents as, which is also `ctx.device`.
 * The host resolves it and sends it as the descriptor's `device`, which wins
 * outright. Only when it is absent does the guest look the persona up in
 * `browser.devices`, then fall back to the session-wide `browser.device`.
 * Independent of whether a browser launches, so a dry run still reports it.
 */
export function resolveSessionDevice(
  descriptor: Pick<SessionDescriptor, "persona" | "device">,
  manifest: Pick<ProjectBundleManifest, "executors">,
): DeviceProfileName | undefined {
  // The descriptor is untrusted JSON to the guest, like the manifest.
  const sent = deviceProfileNameSchema.safeParse(descriptor.device);
  if (sent.success) return sent.data;
  const web: ExecutorManifestEntry | undefined = manifest.executors.find((e) => e.id === "web");
  return resolveDeviceProfileName(descriptor.persona, rawDeviceSelection(web?.config.browser));
}

/**
 * The host validated `browser.device(s)` when the app registered the web
 * executor; the guest still reads the manifest as untrusted JSON, and an
 * unknown name must fall back to no profile rather than crash daemon boot.
 */
function rawDeviceSelection(
  browserConfig: unknown,
): Parameters<typeof resolveDeviceProfileName>[1] {
  if (typeof browserConfig !== "object" || browserConfig === null || Array.isArray(browserConfig)) {
    return undefined;
  }
  const { device, devices } = browserConfig as { device?: unknown; devices?: unknown };
  const parsedDevice = deviceProfileNameSchema.safeParse(device);
  const entries =
    typeof devices === "object" && devices !== null && !Array.isArray(devices)
      ? Object.entries(devices).flatMap(([persona, name]) => {
          const parsed = deviceProfileNameSchema.safeParse(name);
          return parsed.success ? [[persona, parsed.data] as const] : [];
        })
      : [];
  return {
    ...(parsedDevice.success ? { device: parsedDevice.data } : {}),
    devices: Object.fromEntries(entries),
  };
}

/** The profile the browser presents as: the declared device, else the default. */
export function presentedDevice(config: Pick<StagehandLaunchConfig, "device">): DeviceProfileName {
  return config.device ?? DEFAULT_DEVICE_PROFILE;
}

/** Split out so tests can assert the options, above all `disableAPI`. */
export function stagehandOptionsFor(config: StagehandLaunchConfig, fakeAudioCaptureFile?: string) {
  const device = presentedDevice(config);
  const profile = DEVICE_PROFILES[device];
  return {
    env: "LOCAL" as const,
    // When no model is declared, pass a refusing llmClient instead of `model`
    // so Stagehand V3 does not fall back to its OpenAI default or read API keys.
    ...(config.model !== undefined
      ? { model: config.model }
      : { llmClient: unconfiguredLlmClient() }),
    // Never route inference through Stagehand's hosted API: the key must only
    // ever travel the shuru proxy path the user's allowlist declared.
    disableAPI: true,
    verbose: 0 as const,
    // pino's worker-thread transport has nothing to write to in a guest whose
    // stdout the host tails; the daemon's own diagnostics are the log channel.
    disablePino: true,
    // No apiKey: the provider reads the env var holding Shuru's placeholder.
    localBrowserLaunchOptions: {
      executablePath: CHROMIUM_EXECUTABLE,
      headless: config.headless,
      args: chromiumLaunchArgs(config.baseUrl, fakeAudioCaptureFile, device),
      // Stagehand sizes every page it opens from these, replacing its own
      // 1288x711 default.
      viewport: { ...profile.viewport },
      deviceScaleFactor: 1,
      hasTouch: profile.touch,
      // Stagehand adds --remote-allow-origins=*, which lets any web page open
      // the browser's DevTools socket. Its own Node CDP client sends no
      // Origin, so it connects without the flag.
      ignoreDefaultArgs: ["--remote-allow-origins=*"],
    },
    // A Stagehand bump that renames `disableAPI` or any key here must fail
    // typecheck instead of re-enabling the hosted-API path.
  } satisfies V3Options;
}

/** Stagehand's own page type, the one its act/extract `page` option accepts. */
type StagehandPage = NonNullable<ActOptions["page"]>;

interface StagehandActExtract {
  act(
    instruction: string,
    options?: { variables?: Record<string, string>; timeout?: number; page?: StagehandPage },
  ): Promise<unknown>;
  extract(
    instruction: string,
    options?: { timeout?: number; page?: StagehandPage },
  ): Promise<unknown>;
  extract(
    instruction: string,
    schema: z.ZodType,
    options?: { timeout?: number; page?: StagehandPage },
  ): Promise<unknown>;
  /**
   * Stagehand's cumulative per-session token counters. Required, not optional:
   * the host reaches the handle through a cast, so this is the only
   * compile-time check that a Stagehand bump has not renamed them. The
   * synchronous property, not the `metrics` getter, which can fetch from
   * Stagehand's hosted API.
   */
  stagehandMetrics: StagehandTotalsSnapshot;
  /**
   * Stagehand's configured model client, for the compact `act` resolver's one
   * closed-choice request. Going through it keeps the provider, the key path
   * and the proxy exactly those of `act`. Optional so test doubles stay assignable.
   */
  llmClient?: {
    createChatCompletion(request: {
      options: {
        messages: { role: "system" | "user"; content: string }[];
        response_model: { name: string; schema: z.ZodType };
      };
      logger: (line: unknown) => void;
    }): Promise<{
      data: unknown;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        reasoning_tokens?: number;
        cached_input_tokens?: number;
      };
    }>;
  };
  /** For the screen executor's renderer. Optional so test doubles stay assignable. */
  context?: {
    newPage(url?: string): Promise<StagehandRenderTab>;
    setActivePage(page: unknown): void;
  };
}

interface StagehandRenderTab {
  sendCDP<T = unknown>(method: string, params?: object): Promise<T>;
  close(): Promise<void>;
}

/**
 * A render fits its content, so it needs a bound. 4096 px holds a long email
 * and the largest terminal the screen executor accepts.
 */
const MAX_RENDER_SIDE_PX = 4096;

/**
 * Renders in a new tab so the scenario's page is never navigated. The tab
 * runs no script and reaches no network.
 *
 * Opening a tab activates it, and Stagehand resolves `act`/`extract` against
 * the active page. The scenario's page is re-activated as soon as the tab
 * exists, so an abandoned render cannot leave the next `act` aimed at it.
 */
async function renderInSeparateTab(
  context: NonNullable<StagehandActExtract["context"]>,
  scenarioPage: StagehandActivePage,
  html: string,
  width: number | undefined,
  prepare?: (evaluate: (expression: string) => Promise<unknown>) => Promise<void>,
): Promise<Buffer> {
  const tab = await context.newPage("about:blank");
  context.setActivePage(scenarioPage);
  try {
    await tab.sendCDP("Emulation.setScriptExecutionDisabled", { value: true });
    await tab.sendCDP("Network.enable");
    await tab.sendCDP("Network.emulateNetworkConditions", {
      offline: true,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
    const viewport = async (w: number, h: number) =>
      tab.sendCDP("Emulation.setDeviceMetricsOverride", {
        width: w,
        height: h,
        deviceScaleFactor: 1,
        mobile: false,
      });
    // A 1 px viewport makes the layout's content size the content's own size
    // on any axis the caller did not fix.
    await viewport(width ?? 1, 1);
    const { frameTree } = await tab.sendCDP<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
    );
    await tab.sendCDP("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
    // DevTools evaluation still runs with page scripts disabled; it is how the
    // caller reads and masks the drawn text before anything is measured.
    if (prepare !== undefined)
      await prepare(async (expression) => {
        const answer = await tab.sendCDP<{
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        }>("Runtime.evaluate", { expression, returnByValue: true });
        if (answer.exceptionDetails !== undefined)
          throw new Error("the render tab's evaluation threw");
        return answer.result?.value;
      });
    const metrics = await tab.sendCDP<{
      cssContentSize?: { width: number; height: number };
      contentSize?: { width: number; height: number };
    }>("Page.getLayoutMetrics");
    const content = metrics.cssContentSize ?? metrics.contentSize ?? { width: 1, height: 1 };
    const side = (value: number) => Math.min(MAX_RENDER_SIDE_PX, Math.max(1, Math.ceil(value)));
    // A fixed width is a layout width, not a crop: an email built wider than
    // it (a 700 px table) is captured whole.
    const finalWidth = Math.max(width ?? 1, side(content.width));
    const finalHeight = side(content.height);
    await viewport(finalWidth, finalHeight);
    const { data } = await tab.sendCDP<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      clip: { x: 0, y: 0, width: finalWidth, height: finalHeight, scale: 1 },
    });
    return Buffer.from(data, "base64");
  } finally {
    await tab.close().catch(() => undefined);
    // Closing activates whichever tab Chromium picks; name the scenario's again.
    context.setActivePage(scenarioPage);
  }
}

export interface StagehandConsoleMessage {
  type(): string;
  text(): string;
  timestamp(): number | undefined;
  location(): { url?: string; lineNumber?: number; columnNumber?: number };
}

export interface RuntimeExceptionThrownEvent {
  timestamp?: number;
  exceptionDetails?: {
    text?: string;
    url?: string;
    lineNumber?: number;
    exception?: { description?: string };
  };
}

/**
 * The main frame's CDP session, which Stagehand's page already owns. Nothing
 * opens a second connection: it would double every `Network.enable` and race
 * Stagehand's own network manager. `send` and `off` are optional so a page
 * double that only records subscriptions stays assignable.
 */
export interface GuestCdpSession {
  on<P = unknown>(event: string, handler: (params: P) => void): void;
  send?<R = unknown>(method: string, params?: object): Promise<R>;
  off?<P = unknown>(event: string, handler: (params: P) => void): void;
}

/**
 * Members are optional where a page double may lack them; capture then
 * degrades instead of failing the launch.
 */
interface StagehandActivePage {
  locator?: InteractionPage["locator"];
  goto(url: string, options?: { timeoutMs?: number }): Promise<unknown>;
  url(): string;
  screenshot(options?: { type?: "png"; caret?: "hide" | "initial" }): Promise<Buffer>;
  evaluate<R>(expression: string): Promise<R>;
  waitForLoadState?(state: "load" | "networkidle", timeoutMs?: number): Promise<void>;
  waitForSelector?(
    selector: string,
    options?: { state?: "attached" | "visible"; timeout?: number },
  ): Promise<unknown>;
  on?(event: "console", listener: (message: StagehandConsoleMessage) => void): unknown;
  mainFrameId?(): string;
  getSessionForFrame?(frameId: string): GuestCdpSession;
  /**
   * Keyed by CDP session id; how a cross-origin iframe's session is reached.
   * Understudy fills it a round trip after the target attaches, so a lookup
   * can miss and is retried at later verbs.
   */
  getSessionById?(sessionId: string): GuestCdpSession | undefined;
}

interface TargetAttachedEvent {
  sessionId?: string;
  targetInfo?: { targetId?: string; type?: string };
}

/**
 * The buffer lives for the whole session and a page can log thousands of
 * lines a second. The tail diagnoses a failing verb, so the oldest lines are
 * dropped first.
 */
export const CONSOLE_RING_CAPACITY = 500;
/** Bound each entry too: a count-only ring can retain arbitrarily large SUT text. */
export const MAX_CONSOLE_LINE_CHARS = 8 * 1024;

function boundedConsoleLine(line: string): string {
  if (line.length <= MAX_CONSOLE_LINE_CHARS) return line;
  const marker = "… [truncated]";
  // Copy the prefix: a sliced string can otherwise pin the huge CDP payload's
  // backing string even after the original event has been released.
  return Buffer.from(
    `${line.slice(0, MAX_CONSOLE_LINE_CHARS - marker.length)}${marker}`,
    "utf8",
  ).toString("utf8");
}

export interface ConsoleRing {
  push(line: string): void;
  /**
   * An uncaught page exception rides the ring like a console line but is
   * counted apart: the executor writes the console log for one even when the
   * verb passes, and the line itself does not show its source.
   */
  pushException(line: string): void;
  /** Snapshot (never a drain): each failing verb's log carries the session tail. */
  lines(): readonly string[];
  /**
   * Exceptions the ring still holds, not all the session saw: an evicted
   * exception line no longer counts.
   */
  exceptions(): number;
}

export function createConsoleRing(capacity = CONSOLE_RING_CAPACITY): ConsoleRing {
  const buffer: { line: string; exception: boolean }[] = [];
  let dropped = 0;
  let exceptions = 0;
  const add = (line: string, exception: boolean): void => {
    if (buffer.length >= capacity) {
      const evicted = buffer.shift();
      dropped += 1;
      if (evicted?.exception === true) exceptions -= 1;
    }
    buffer.push({ line: boundedConsoleLine(line), exception });
    if (exception) exceptions += 1;
  };
  return {
    push: (line) => add(line, false),
    pushException: (line) => add(line, true),
    lines() {
      const held = buffer.map((entry) => entry.line);
      return dropped > 0
        ? [`[attest: ${dropped} earlier console line(s) dropped by the ring buffer]`, ...held]
        : held;
    },
    exceptions: () => exceptions,
  };
}

/** One console message as a log line: `[iso-time] type url:line: text`. */
export function formatConsoleLine(message: StagehandConsoleMessage): string {
  const ts = message.timestamp();
  const when = ts !== undefined ? new Date(ts).toISOString() : "unknown-time";
  const loc = message.location();
  const where =
    loc.url !== undefined && loc.url !== ""
      ? ` ${boundedConsoleLine(loc.url)}${loc.lineNumber !== undefined ? `:${loc.lineNumber}` : ""}`
      : "";
  return boundedConsoleLine(
    `[${when}] ${boundedConsoleLine(message.type())}${where}: ${boundedConsoleLine(message.text())}`,
  );
}

/** Same shape as a console line, with `error` in the type slot. */
export function formatExceptionLine(event: RuntimeExceptionThrownEvent): string {
  const when =
    event.timestamp !== undefined ? new Date(event.timestamp).toISOString() : "unknown-time";
  const details = event.exceptionDetails;
  const where =
    details?.url !== undefined && details.url !== ""
      ? ` ${boundedConsoleLine(details.url)}${details.lineNumber !== undefined ? `:${details.lineNumber}` : ""}`
      : "";
  const description = details?.exception?.description ?? details?.text ?? "uncaught exception";
  return boundedConsoleLine(`[${when}] error${where}: ${boundedConsoleLine(description)}`);
}

/** Null when the page does not expose one. */
function mainFrameSessionOf(page: StagehandActivePage): GuestCdpSession | null {
  try {
    const frameId = page.mainFrameId?.();
    if (frameId === undefined) return null;
    return page.getSessionForFrame?.(frameId) ?? null;
  } catch {
    return null;
  }
}

/** Every hook is guarded: no capture failure may take down a launch. */
function attachConsoleCapture(
  page: StagehandActivePage,
  ring: ConsoleRing,
  session: GuestCdpSession | null,
): void {
  try {
    page.on?.("console", (message) => {
      try {
        ring.push(formatConsoleLine(message));
      } catch {
        // A malformed message must not kill the listener for later ones.
      }
    });
  } catch {
    // No console surface: the buffer stays empty.
  }
  if (session === null) return;
  try {
    // `Runtime.exceptionThrown` needs the Runtime domain. Console capture
    // enables it only when `page.on("console")` exists, so enable it here too
    // (idempotent).
    session.send?.("Runtime.enable")?.catch((e: unknown) => {
      // A rejected enable can leave the log short an uncaught error, so the
      // reason is written into the log.
      ring.push(
        `[attest: the CDP Runtime domain could not be enabled (${e instanceof Error ? e.message : String(e)}); uncaught page exceptions may be missing from this log]`,
      );
    });
    session.on<RuntimeExceptionThrownEvent>("Runtime.exceptionThrown", (params) => {
      try {
        ring.pushException(formatExceptionLine(params));
      } catch {
        // Same containment as above.
      }
    });
  } catch {
    // Exceptions then surface only through verb failures — degraded, not fatal.
  }
}

/**
 * A CDP session covers one target, and a cross-origin iframe is its own
 * target, so each one needs its own subscription. `Target.attachedToTarget`
 * announces them on the page's session.
 *
 * Child capture is not total: a child's session is reachable only through
 * `getSessionById`, which understudy fills a round trip after the attach
 * event, so a child's first requests can be missed. The coverage record
 * publishes announced and subscribed counts so an empty log is never read as
 * "no requests".
 *
 * @returns a resync to call at verb boundaries, which picks up child sessions
 * adopted since the last verb.
 */
function attachNetworkCapture(
  page: StagehandActivePage,
  session: GuestCdpSession | null,
  recorder: NetworkRecorder,
  // Fed the same raw events: what a click's `awaitResponse` reads.
  responses?: ResponseWatch,
  // Main session only: an out-of-process child frame's document is not the page's.
  documents?: DocumentWatch,
): NetworkCapture {
  if (session === null) {
    recorder.markUnavailable(
      "no CDP session was reachable through the Stagehand page, so no network events were captured for this session",
    );
    return { resync: () => undefined, ready: notReady("no CDP session was reachable") };
  }

  /**
   * A frame detached before understudy adopted its session never becomes
   * adoptable, so the map needs a bound; the oldest are forgotten first. 256
   * is far more than a page holds pending between verb-boundary resyncs. A
   * forgotten target is still counted as announced.
   */
  const PENDING_CHILD_CAP = 256;
  /** Child targets seen but not yet subscribable: target id → CDP session id. */
  const pendingChildren = new Map<string, string>();

  const subscribeChild = (child: GuestCdpSession, targetId: string): void => {
    try {
      // Tagged with the target id: a CDP `requestId` is unique only within its
      // own target, so untagged merging would fuse two targets' identically
      // numbered requests into one span that describes neither.
      child.on("Network.requestWillBeSent", (p) => {
        recorder.requestWillBeSent(p, targetId);
        responses?.requestWillBeSent(p, targetId);
      });
      child.on("Network.responseReceived", (p) => {
        recorder.responseReceived(p, targetId);
        responses?.responseReceived(p, targetId);
      });
      child.on("Network.loadingFailed", (p) => {
        recorder.loadingFailed(p, targetId);
        responses?.loadingFailed(p, targetId);
      });
      child.on("Network.loadingFinished", (p) => recorder.loadingFinished(p, targetId));
      child.on("Network.dataReceived", (p) => recorder.dataReceived(p, targetId));
      // A cross-origin iframe INSIDE a cross-origin iframe attaches to its
      // parent's session, not the page's, so the watch follows the tree down.
      watchChildTargets(child);
      const enabled = child.send?.("Network.enable");
      if (enabled === undefined) {
        // No `send`, so no confirmed enable: the target stays counted as
        // announced, not subscribed.
        return;
      }
      // Counted as subscribed only once the enable resolves.
      enabled.then(
        () => recorder.markChildSubscribed(targetId),
        () => undefined,
      );
    } catch {
      // Same: the coverage marker reports the target as announced, not
      // subscribed.
    }
  };

  /** Registry lookups and subscriptions only, so it is safe at the head of any verb. */
  const resyncChildTargets = (): void => {
    if (pendingChildren.size === 0) return;
    for (const [targetId, sessionId] of [...pendingChildren]) {
      let child: GuestCdpSession | undefined;
      try {
        child = page.getSessionById?.(sessionId);
      } catch {
        child = undefined;
      }
      // Not adopted yet: stays pending for the next verb.
      if (child === undefined) continue;
      pendingChildren.delete(targetId);
      subscribeChild(child, targetId);
    }
  };

  function watchChildTargets(on: GuestCdpSession): void {
    try {
      on.on<TargetAttachedEvent>("Target.attachedToTarget", (evt) => {
        try {
          const targetId = evt?.targetInfo?.targetId;
          // Workers and Chromium's internal pages attach here too; only an
          // `iframe` target is a browsing context.
          if (evt?.targetInfo?.type !== "iframe") return;
          if (typeof targetId !== "string" || targetId === "") return;
          recorder.markChildTargetSeen(targetId);
          const sessionId = evt?.sessionId;
          if (typeof sessionId !== "string" || sessionId === "") return;
          pendingChildren.set(targetId, sessionId);
          // Maps iterate in insertion order, so the first key is the oldest.
          while (pendingChildren.size > PENDING_CHILD_CAP) {
            const oldest = pendingChildren.keys().next().value;
            if (oldest === undefined) break;
            pendingChildren.delete(oldest);
          }
          // Usually too early — understudy adopts the session a round trip
          // later — but free to try, and it wins whenever adoption already ran.
          resyncChildTargets();
        } catch {
          // A malformed event must not kill the watch for later ones.
        }
      });
    } catch {
      // No target events on this session: child traffic is absent and uncounted.
    }
  }

  let ready: Promise<void> = Promise.resolve();
  try {
    // Understudy already enables the domain, so this send is redundant. Its
    // outcome is recorded as a raw fact (`mainEnable`), not as a coverage claim.
    const enabled = session.send?.("Network.enable");
    if (enabled !== undefined) {
      // A click waiting for a response needs the domain CONFIRMED: unlike the
      // log, it would otherwise wait for an event that may never come.
      ready = enabled.then(() => undefined);
      ready.catch(() => undefined);
      enabled.then(
        () => recorder.markMainEnable("confirmed"),
        (e: unknown) => {
          recorder.markMainEnable("refused");
          // Recorded, not swallowed: an absent log file reads as "attached, saw
          // no request". Hedged because the domain may already have been on.
          recorder.markUnavailable(
            `the CDP Network domain could not be enabled on the Stagehand session (${e instanceof Error ? e.message : String(e)}); requests made by this session may be missing from this log`,
          );
        },
      );
    }
    session.on("Network.requestWillBeSent", (p) => {
      recorder.requestWillBeSent(p);
      responses?.requestWillBeSent(p);
    });
    session.on("Network.responseReceived", (p) => {
      recorder.responseReceived(p);
      responses?.responseReceived(p);
      documents?.responseReceived(p);
    });
    session.on("Network.loadingFailed", (p) => {
      recorder.loadingFailed(p);
      responses?.loadingFailed(p);
    });
    session.on("Network.loadingFinished", (p) => recorder.loadingFinished(p));
    session.on("Network.dataReceived", (p) => recorder.dataReceived(p));
    session.on("Page.frameNavigated", (p) => recorder.frameNavigated(p));
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    recorder.markUnavailable(
      `network capture could not subscribe to the Stagehand CDP session: ${reason}`,
    );
    return { resync: () => undefined, ready: notReady(reason) };
  }
  // Separate from the main subscription's try: failing to WATCH for child
  // targets does not invalidate the main-frame capture that just succeeded.
  watchChildTargets(session);
  return { resync: resyncChildTargets, ready };
}

interface NetworkCapture {
  resync: () => void;
  ready: Promise<void>;
}

/** A readiness that has failed, with no unhandled rejection if nobody waits. */
function notReady(reason: string): Promise<void> {
  const failed = Promise.reject(new Error(reason));
  failed.catch(() => undefined);
  return failed;
}

/**
 * Composes the driver handle the web executor drives (`StagehandDriver` in
 * executors/web.ts) from Stagehand v3's split surface: `act`/`extract` live
 * on the Stagehand instance, navigation on the understudy page.
 *
 * Each verb resyncs network capture to the page's child targets on entry.
 * `networkLog()` and `consoleLines()` stay in-memory snapshots because the
 * executor reads them on the abort path too, where a CDP send would call into
 * a browser that is being torn down.
 */
export function driverHandleFor(
  stagehand: StagehandActExtract,
  page: StagehandActivePage,
  options?: { modelConfigured?: boolean; device?: DeviceProfileName; inventory?: boolean },
) {
  const modelConfigured = options?.modelConfigured ?? true;
  const device = options?.device;
  // The same object, as the type Stagehand's options name. Launch always hands
  // over Stagehand's own page (narrowed to the members used here).
  const pinned = page as unknown as StagehandPage;
  const ring = createConsoleRing();
  const network = createNetworkRecorder({
    trackSent: options?.inventory === true,
    mainFrameId: () => page.mainFrameId?.(),
  });
  const responses = createResponseWatch();
  const session = mainFrameSessionOf(page);
  attachConsoleCapture(page, ring, session);
  const documents = createDocumentWatch(() => page.mainFrameId?.());
  const capture = attachNetworkCapture(page, session, network, responses, documents);
  const resyncNetworkTargets = capture.resync;
  const dialogRecorder = session?.send ? createDialogRecorder(session) : undefined;
  const browserLog = session?.send ? createBrowserLog(session) : undefined;
  // Only for a suite that runs per device: the recorder installs a CDP binding
  // and a script in every document, which an unrelated run must not carry.
  const uses =
    options?.inventory === true && device !== undefined && session?.send
      ? createUseRecorder(session)
      : undefined;
  // Stagehand counts only what its own handlers spend. The compact resolver
  // calls the model client directly, so its spend is kept here and added to
  // every snapshot: the executor bills a call as the difference of two.
  const chosen: StagehandTotalsSnapshot = {
    totalPromptTokens: 0,
    totalCompletionTokens: 0,
    totalReasoningTokens: 0,
    totalCachedInputTokens: 0,
    totalInferenceTimeMs: 0,
  };
  let scheme: "light" | "dark" | undefined;
  const crashed = session?.send ? new AbortController() : undefined;
  let crashReady: Promise<void> = Promise.resolve();
  let disposeCrashObserver = () => {};
  if (session && crashed) {
    let observing = true;
    const unavailable = () => {
      if (!observing) return;
      disposeCrashObserver();
      crashed.abort(new Error("leased browser page became unavailable"));
    };
    disposeCrashObserver = () => {
      observing = false;
      try {
        session.off?.("Inspector.targetCrashed", unavailable);
      } catch {
        // Teardown must still close Chromium if its event emitter detached.
      }
    };
    try {
      // Stagehand 3.3 can leave evaluate pending forever after renderer death.
      // Publish the owned target's terminal signal separately: the executor
      // must still track the original read and invalidate its supervised page.
      session.on("Inspector.targetCrashed", unavailable);
      crashReady =
        session.send?.("Inspector.enable").then(() => undefined, unavailable) ?? Promise.resolve();
    } catch {
      // A refused liveness subscription is a browser capability failure,
      // never evidence that the page safely survived a crash.
      unavailable();
    }
  }
  return {
    page: {
      // Keep declaration emit on the global type, not Node's private module path.
      ...(crashed ? { crashSignal: crashed.signal as AbortSignal } : {}),
      ...(page.locator
        ? {
            interact: async (
              kind: "click" | "fill",
              selector: string,
              value: string | undefined,
              signal: AbortSignal,
              verifyValue?: boolean,
            ) => {
              resyncNetworkTargets();
              try {
                // Non-browser guests do not stage Stagehand. Keep the locator
                // adapter behind the same real-browser boundary as launch.
                const { interactWithBrowser } = await import("./browser-interaction.js");
                await interactWithBrowser(
                  page as InteractionPage,
                  kind,
                  selector,
                  value,
                  signal,
                  verifyValue,
                );
              } finally {
                if (!signal.aborted) resyncNetworkTargets();
              }
            },
          }
        : {}),
      ...(session?.send
        ? {
            setInputFiles: (selector: string, file: string, signal: AbortSignal) =>
              setBrowserInputFile(session, selector, file, signal),
            press: async (key: string, signal: AbortSignal) => {
              resyncNetworkTargets();
              try {
                await pressBrowserKey(session, key, signal);
              } finally {
                // A key can navigate (Enter on a link), which creates frames.
                if (!signal.aborted) resyncNetworkTargets();
              }
            },
          }
        : {}),
      // The inventory's rings, read between an action's start and its end. Only
      // under `browser.runOn` (see `uses` above), so absence means "not asked".
      ...(uses !== undefined && device !== undefined
        ? {
            controls: {
              device,
              mark: () => ({ use: uses.mark(), request: network.requestCursor() }),
              since: (mark: { use: number; request: number }): RawActivity => {
                const recorded = uses.since(mark.use);
                const requested = network.requestsSince(mark.request);
                return {
                  messages: recorded.messages,
                  requests: requested.requests,
                  lost: recorded.lost || requested.lost,
                };
              },
            },
          }
        : {}),
      // Present for any profiled session; the executor decides whether the suite asked for views.
      ...(device !== undefined && session?.send
        ? {
            emulateView: async (view: ViewName | null) => {
              // Read once, before any view has changed it, so a restore can pin it.
              if (view !== null && scheme === undefined)
                scheme =
                  (await page.evaluate<unknown>(COLOR_SCHEME_EXPRESSION)) === true
                    ? "dark"
                    : "light";
              for (const command of viewCommands(view, device, scheme))
                await session.send?.(command.method, command.params);
            },
          }
        : {}),
      // Only where network events can arrive at all: a click asking for the
      // response it caused must fail loudly without them, never wait blind.
      ...(session !== null
        ? {
            watchResponses: (match: ResponseMatch) => responses.begin(match),
            watchDocument: (headers: readonly string[]) => documents.begin(headers),
            networkReady: capture.ready,
          }
        : {}),
      ...(dialogRecorder !== undefined
        ? { recordDialogs: () => dialogRecorder.arm(), readDialogs: () => dialogRecorder.read() }
        : {}),
      ...(browserLog !== undefined ? { readBrowserLog: () => browserLog.read() } : {}),
      goto: async (url: string, opts?: { timeout?: number }) => {
        resyncNetworkTargets();
        try {
          return await page.goto(
            url,
            opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : undefined,
          );
        } finally {
          // Navigation creates cross-origin frames, so resync right after it.
          resyncNetworkTargets();
        }
      },
      url: () => page.url(),
      // `caret: "initial"` skips Stagehand 3.3's caret hiding, which injects a
      // style into every frame in its registry and waits up to 1 s for each frame
      // without a main world (a sandboxed or stale cross-site iframe): about 2 s
      // per screenshot. No assertion reads the caret.
      //
      // Brought to the front first: on Linux, headless Chromium stops producing
      // frames for a tab another tab has replaced in front, and a capture of it
      // never returns. Best effort, so a failed activation does not lose a
      // capture that would have worked.
      screenshot: async (opts?: { type?: "png" }) => {
        await Promise.resolve()
          .then(() => session?.send?.("Page.bringToFront"))
          .catch(() => undefined);
        if (session?.send === undefined) return page.screenshot({ ...opts, caret: "initial" });
        // The command Stagehand sends for this call, plus `optimizeForSpeed`:
        // the same pixels with light compression. In the guest an ordinary page
        // takes 30 to 55 ms either way; an image-filled 1920x1080 one drops from
        // about 480 to 200 ms. The runner recompresses once the run is over.
        const { data } = await session.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
          optimizeForSpeed: true,
        });
        return Buffer.from(data, "base64");
      },
      content: () => page.evaluate<string>("document.documentElement.outerHTML"),
      // Wrapped, not referenced: a bare method reference loses understudy's
      // `this`. Resynced first because the executor's polls enter here.
      evaluate: (expression: string) => {
        resyncNetworkTargets();
        return page.evaluate<unknown>(expression);
      },
      // Forwarded only when understudy provides them; wrapped for `this`.
      ...(page.waitForLoadState !== undefined
        ? {
            waitForLoadState: (state: "load" | "networkidle", timeoutMs?: number) =>
              page.waitForLoadState?.(state, timeoutMs) ?? Promise.resolve(),
          }
        : {}),
      ...(page.waitForSelector !== undefined
        ? {
            waitForSelector: (
              selector: string,
              opts?: { state?: "attached" | "visible"; timeout?: number },
            ) => {
              resyncNetworkTargets();
              return page.waitForSelector?.(selector, opts) ?? Promise.resolve(undefined);
            },
          }
        : {}),
    },
    act: (instruction: string, opts?: { variables?: Record<string, string>; timeout?: number }) => {
      if (!modelConfigured) return Promise.reject(new Error(unconfiguredModelMessage("web.act")));
      resyncNetworkTargets();
      return stagehand.act(instruction, {
        ...(opts?.variables !== undefined ? { variables: opts.variables } : {}),
        ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
        // Pinned to the scenario's page. Unpinned, Stagehand acts on the most
        // recently activated tab, which a popup from the page under test
        // becomes. The credential variables would then be typed there, while
        // every capture still shows this page.
        page: pinned,
      });
    },
    extract: (instruction: string, opts?: { timeout?: number; schema?: z.ZodType }) => {
      if (!modelConfigured)
        return Promise.reject(new Error(unconfiguredModelMessage("web.extract")));
      resyncNetworkTargets();
      // Pinned to the scenario's page for the same reason as `act`.
      const options = {
        ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}),
        page: pinned,
      };
      // Schema stays a separate argument: Stagehand detects Zod in second
      // position at runtime.
      return opts?.schema === undefined
        ? stagehand.extract(instruction, options)
        : stagehand.extract(instruction, opts.schema, options);
    },
    ...(modelConfigured && stagehand.llmClient !== undefined
      ? {
          choose: async (
            messages: { role: "system" | "user"; content: string }[],
            schema?: z.ZodType,
          ) => {
            resyncNetworkTargets();
            const started = Date.now();
            const { actChoiceSchema } = await import("../../../executors/web-fast-act.js");
            const reply = await stagehand.llmClient?.createChatCompletion({
              options: {
                messages,
                response_model: { name: "Choice", schema: schema ?? actChoiceSchema },
              },
              logger: () => undefined,
            });
            chosen.totalPromptTokens += reply?.usage?.prompt_tokens ?? 0;
            chosen.totalCompletionTokens += reply?.usage?.completion_tokens ?? 0;
            chosen.totalReasoningTokens += reply?.usage?.reasoning_tokens ?? 0;
            chosen.totalCachedInputTokens += reply?.usage?.cached_input_tokens ?? 0;
            chosen.totalInferenceTimeMs += Date.now() - started;
            return reply?.data;
          },
        }
      : {}),
    consoleLines: () => ring.lines(),
    pageExceptionCount: () => ring.exceptions(),
    networkLog: () => network.toJsonl(),
    networkQuietMs: (since?: number) => network.quietMs(since),
    networkActionBegan: () => network.actionBegan(),
    // The screen executor's renderer (executors/screen.ts ScreenRenderer).
    ...(stagehand.context !== undefined
      ? {
          renderHtml: (
            html: string,
            width: number | undefined,
            prepare?: (evaluate: (expression: string) => Promise<unknown>) => Promise<void>,
          ) =>
            renderInSeparateTab(
              stagehand.context as NonNullable<StagehandActExtract["context"]>,
              page,
              html,
              width,
              prepare,
            ),
        }
      : {}),
    // Snapshotted into a fresh object: the instance mutates the record in
    // place, so handing out the live reference would make every delta zero.
    metrics: () => {
      // Widened on purpose: a late-initialized property would be `undefined` at
      // runtime, and "nothing measured" beats a bogus all-zero snapshot.
      const m: StagehandTotalsSnapshot | undefined = stagehand.stagehandMetrics;
      return m === undefined
        ? undefined
        : {
            ...m,
            totalPromptTokens: m.totalPromptTokens + chosen.totalPromptTokens,
            totalCompletionTokens: m.totalCompletionTokens + chosen.totalCompletionTokens,
            totalReasoningTokens: m.totalReasoningTokens + chosen.totalReasoningTokens,
            totalCachedInputTokens: m.totalCachedInputTokens + chosen.totalCachedInputTokens,
            totalInferenceTimeMs: m.totalInferenceTimeMs + chosen.totalInferenceTimeMs,
          };
    },
    /** The one resolved CDP session, for the daemon's live screencast. `null` when the page exposes none. */
    cdpSession: session,
    ready: uses === undefined ? crashReady : crashReady.then(() => uses.ready),
    dispose: () => {
      disposeCrashObserver();
      uses?.dispose();
    },
  };
}

/**
 * Exported so a browser test runs the production init order against its own
 * Chromium binary: the launch itself writes managed policy under /etc.
 */
export async function initScenarioPage(
  stagehand: InstanceType<typeof import("@browserbasehq/stagehand").Stagehand>,
  config: Pick<StagehandLaunchConfig, "device">,
) {
  await stagehand.init();

  // Stagehand 3.3 has no `.page` getter: the driving
  // page is the context's active one, falling back to the first it opened.
  const page = stagehand.context.activePage() ?? stagehand.context.pages()[0];
  if (page === undefined) {
    await stagehand.close().catch(() => undefined);
    throw new Error("Stagehand initialized but opened no page");
  }

  await applyDeviceEmulation(page, presentedDevice(config));
  return page;
}

/**
 * A throw here rejects daemon boot, so the hello is never answered and the
 * host reports a provisioning failure (ADR-002).
 */
export async function launchStagehandBrowser(config: StagehandLaunchConfig): Promise<{
  page: unknown;
  filesystem: "shared";
  cookies?: BrowserCookies;
  /** Carried to the session's browser resource, where `web` refuses every action. */
  renderOnly?: true;
  close(): Promise<void>;
  cdpSession: GuestCdpSession | null;
}> {
  forbidCertificateOverride();
  const fakeAudioCaptureFile = resolveFakeAudioCaptureFile();

  // Together, not in turn: the settle wait only sleeps between reads of
  // procfs, and loading Stagehand takes about as long as the addresses need.
  // Chromium still starts after both, which is the order that matters.
  const [{ Stagehand }] = await Promise.all([
    import("@browserbasehq/stagehand"),
    awaitIpv6Settled(),
  ]);
  const { createBrowserCookies } = await import("../../../runtime/browser-cookies.js");
  const stagehand = new Stagehand(stagehandOptionsFor(config, fakeAudioCaptureFile));
  const page = await initScenarioPage(stagehand, config);

  // One throwaway navigation absorbs a residual ERR_NETWORK_CHANGED. It must
  // go through the network stack (about:blank never leaves the renderer), so
  // it aims at a loopback port nothing listens on. A render-only browser never
  // uses the network stack, so it never navigates at all.
  if (config.renderOnly !== true) {
    await page.goto("http://127.0.0.1:1/", { timeoutMs: 3_000 }).catch(() => undefined);
  }

  const handle = driverHandleFor(stagehand, page as unknown as StagehandActivePage, {
    modelConfigured: config.model !== undefined,
    ...(config.device !== undefined ? { device: config.device } : {}),
    inventory: config.inventory === true,
  });
  // Finish liveness setup before a matching first read can precede a rejected
  // Inspector.enable; the signal carries failures without exposing CDP errors.
  await handle.ready;
  return {
    page: handle,
    ...(handle.cdpSession
      ? { cookies: createBrowserCookies(handle.cdpSession, () => page.url()) }
      : {}),
    // env:LOCAL launches Chromium inside the same guest filesystem.
    filesystem: "shared",
    ...(config.renderOnly === true ? { renderOnly: true as const } : {}),
    close: async () => {
      handle.dispose();
      await stagehand.close();
    },
    cdpSession: handle.cdpSession,
  };
}
