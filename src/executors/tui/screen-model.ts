/**
 * The terminal's screen, kept by xterm's headless emulator: the same parser
 * a browser terminal uses, so cursor movement, alternate screens and
 * redraws land where a person would see them.
 */
import xterm from "@xterm/headless";

/**
 * OSC 7501 rev 0.4 feature detection reply: "?" then the states and kinds
 * this terminal accepts. The lists are the spec's fixed rev 0.4 sets, which
 * is everything the status reader understands. Some programs (Claude Code
 * among them) report status only after they get this reply.
 */
export const PROGRAM_STATUS_QUERY_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

export interface ScreenSnapshot {
  columns: number;
  rows: number;
  /** Every visible row, right-trimmed. */
  lines: string[];
  /** Zero-based, relative to the top visible row. */
  cursor: { row: number; col: number };
  title: string | null;
}

export class ScreenModel {
  private readonly terminal: InstanceType<typeof xterm.Terminal>;
  private title: string | null = null;
  private disposed = false;
  // What a disposed terminal last showed: a session's observation outlives its emulator.
  private last: ScreenSnapshot;
  // xterm drops queued callbacks when disposed; these are settled by hand so
  // an action awaiting a flush never outlives its session.
  private readonly pendingFlushes = new Set<() => void>();

  /**
   * `reply` receives the bytes a real terminal would send back to the
   * program: answers to device queries (cursor position, device attributes)
   * and to the OSC 7501 query. Many full-screen programs wait for those.
   */
  constructor(columns: number, rows: number, reply: (data: string) => void) {
    this.terminal = new xterm.Terminal({
      cols: columns,
      rows,
      // Only the visible screen is ever read, so nothing scrolled off is
      // kept: memory stays at one screen however much the program prints.
      scrollback: 0,
      allowProposedApi: true,
    });
    this.terminal.onTitleChange((title) => {
      this.title = title;
    });
    this.terminal.onData(reply);
    // Reports themselves are read from the raw bytes by the status reader;
    // this handler only answers the query, which needs a reply on the wire.
    this.terminal.parser.registerOscHandler(7501, (data) => {
      if (data === "?") reply(PROGRAM_STATUS_QUERY_REPLY);
      return true;
    });
    this.last = this.read();
  }

  /** `done` runs once xterm has parsed these bytes; read the screen only after it. */
  write(bytes: Uint8Array, done: () => void): void {
    if (this.disposed) return;
    this.terminal.write(bytes, done);
  }

  /** Resolves once every earlier write has been parsed. */
  flush(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((resolve) => {
      const settle = (): void => {
        this.pendingFlushes.delete(settle);
        resolve();
      };
      this.pendingFlushes.add(settle);
      this.terminal.write("", settle);
    });
  }

  /** DECCKM: cursor keys then send `ESC O x`, which is what the program asked for. */
  get applicationCursor(): boolean {
    return this.terminal.modes.applicationCursorKeysMode;
  }

  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
  }

  snapshot(): ScreenSnapshot {
    if (!this.disposed) this.last = this.read();
    return this.last;
  }

  private read(): ScreenSnapshot {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let row = 0; row < this.terminal.rows; row += 1)
      // xterm's own trim keeps spaces the program wrote; they look the same as
      // untouched cells, so they go too.
      lines.push(
        buffer
          .getLine(buffer.baseY + row)
          ?.translateToString(true)
          .trimEnd() ?? "",
      );
    return {
      columns: this.terminal.cols,
      rows: this.terminal.rows,
      lines,
      cursor: { row: buffer.cursorY, col: buffer.cursorX },
      title: this.title,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.last = this.read();
    this.disposed = true;
    this.terminal.dispose();
    for (const settle of [...this.pendingFlushes]) settle();
  }
}
