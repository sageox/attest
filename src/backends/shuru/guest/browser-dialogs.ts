export interface DialogSession {
  on<P = unknown>(event: string, handler: (params: P) => void): void;
  send?<R = unknown>(method: string, params?: object): Promise<R>;
}

export type WebDialogType = "alert" | "confirm" | "prompt" | "beforeunload" | "other";

// A page in an alert loop must not grow the session's memory. Any count above
// zero already answers "did the page open a dialog".
const MAX_RECORDED_DIALOGS = 32;

/**
 * Records and closes JavaScript dialogs from the browser side: nothing is
 * installed in the page. Only the type is kept, since a dialog's message is
 * page text and may carry anything.
 *
 * It covers this one page. A same-origin frame reports on its parent's target
 * and Chromium refuses dialogs from cross-origin frames, but a popup is its own
 * target: its dialogs are not recorded.
 *
 * Opt-in, because closing a confirm answers it "no", which changes what a page
 * does.
 */
export function createDialogRecorder(session: DialogSession) {
  const dialogs: { type: WebDialogType }[] = [];
  let subscribed = false;
  let confirmed = false;
  let arming: Promise<void> | undefined;
  return {
    arm(): Promise<void> {
      arming ??= (async () => {
        if (session.send === undefined) throw new Error("no CDP send on this session");
        const send = session.send.bind(session);
        // Once only, so a retry after a refused enable cannot close a dialog twice.
        if (!subscribed) {
          subscribed = true;
          session.on<{ type?: string }>("Page.javascriptDialogOpening", ({ type }) => {
            const known = type === "alert" || type === "confirm" || type === "prompt";
            const kind = known || type === "beforeunload" ? type : "other";
            if (dialogs.length < MAX_RECORDED_DIALOGS) dialogs.push({ type: kind });
            // Accept beforeunload so a page's guard cannot hold a navigation back
            // (Playwright closes it the same way). A refused close leaves the page
            // blocked, so the next read times out instead of returning a clean result.
            send("Page.handleJavaScriptDialog", { accept: type === "beforeunload" }).catch(
              () => undefined,
            );
          });
        }
        // The event is only delivered with the Page domain on. Without this
        // confirmed, an empty record would read as "no dialog opened".
        await send("Page.enable");
        confirmed = true;
      })().catch((error: unknown) => {
        arming = undefined;
        throw error;
      });
      return arming;
    },
    /** Every dialog since recording was confirmed on, oldest first. Undefined
     *  until then, so a failed or pending start cannot read as none opened. */
    read(): { type: WebDialogType }[] | undefined {
      return confirmed ? dialogs.map((dialog) => ({ ...dialog })) : undefined;
    },
  };
}
