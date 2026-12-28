/** How long a pane must show the same frame before a result line that nobody can parse is the worker's last word. */
const STILL_MS = 5_000;
/** The same when the frame holds one of the CLI's own marks of work, which can be an old one: a list it once wrote, say. */
const MARKED_STILL_MS = 60_000;

/**
 * Row 618: a worker can have its own result token on screen while it still works. It looked the line up in its brief, or printed a
 * file that holds it. A trailer that does not parse therefore ends the turn only when the turn is over: the pane has stopped
 * changing, where a CLI at work redraws its timer every second, and the driver doesn't say that the worker is busy or asks for an answer.
 */
export class BrokenTrailer {
  private frame: string | undefined;
  private since = 0;

  /** `stallMs` is the attempt's stall window: the wait stays well inside it. */
  constructor(private readonly stallMs: number) {}

  /** One was on the last frame, so the next look comes soon. */
  get shown(): boolean { return this.frame !== undefined; }

  /** One look at the pane. `frame` is undefined when it shows no broken trailer; `busy` is what the driver says, `marked` what is in the frame. */
  ends(frame: string | undefined, busy: boolean, marked = false, now = Date.now()): boolean {
    if (frame === undefined || busy || frame !== this.frame) {
      this.frame = frame;
      this.since = now;
      return false;
    }
    return now - this.since >= Math.min(marked ? MARKED_STILL_MS : STILL_MS, this.stallMs / 4);
  }
}
