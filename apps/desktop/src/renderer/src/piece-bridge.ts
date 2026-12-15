/**
 * Talks to a template page in an iframe (src/shared/template-bridge.ts): one request at a time is
 * enough for a preview, so a seek asked for while another is drawing replaces any waiting one.
 */
import { BRIDGE, type BridgeFormat, type BridgeParams, type ErrorPhase, type HostMessage, isPageMessage } from '../../shared/template-bridge';

export interface PageError {
  phase: ErrorPhase;
  message: string;
  frame?: number;
  stack?: string;
}

type Request = { type: 'init'; format: BridgeFormat; params: BridgeParams; frame: number } | { type: 'seek'; frame: number } | { type: 'update'; params: BridgeParams };

/** How long one frame may take before the preview says the page is not answering. */
const TIMEOUT_MS = 15_000;

export interface BridgeEvents {
  /** The page registered its composition (again, after a reload): send init. */
  onReady(): void;
  /** A frame is on screen; `ms` is how long the page took to draw it. */
  onDone(frame: number, ms: number): void;
  onError(error: PageError): void;
}

export class PieceBridge {
  private frameEl: HTMLIFrameElement | null = null;
  private nextId = 1;
  private inFlight: { id: number; timer: number } | null = null;
  /** Waiting for the request in flight: the latest init or update, and the latest seek (sent after it). */
  private control: Request | null = null;
  private seek: number | null = null;
  private readonly listener = (e: MessageEvent) => this.onMessage(e);

  constructor(private readonly events: BridgeEvents) {
    window.addEventListener('message', this.listener);
  }

  attach(el: HTMLIFrameElement | null): void {
    this.frameEl = el;
  }

  /** The page is being loaded again: forget what was asked of the old one. */
  reset(): void {
    if (this.inFlight) window.clearTimeout(this.inFlight.timer);
    this.inFlight = null;
    this.control = null;
    this.seek = null;
  }

  dispose(): void {
    this.reset();
    window.removeEventListener('message', this.listener);
  }

  get busy(): boolean {
    return this.inFlight !== null;
  }

  send(request: Request): void {
    if (!this.inFlight) return this.post(request);
    if (request.type === 'seek') this.seek = request.frame;
    // An init replaces anything before it; an update does not replace a waiting init (init carries params too).
    else if (request.type === 'init' || this.control?.type !== 'init') this.control = request;
    else this.control = { ...this.control, params: request.params };
  }

  private post(request: Request): void {
    const win = this.frameEl?.contentWindow;
    if (!win) return;
    const id = this.nextId++;
    const timer = window.setTimeout(() => {
      if (this.inFlight?.id !== id) return;
      this.inFlight = null;
      this.events.onError({ phase: 'render', message: `The page did not finish the frame within ${TIMEOUT_MS / 1000} s.` });
    }, TIMEOUT_MS);
    this.inFlight = { id, timer };
    win.postMessage({ bridge: BRIDGE, id, ...request } as HostMessage, '*');
  }

  private next(): void {
    if (this.control) {
      const req = this.control;
      this.control = null;
      this.post(req);
    } else if (this.seek !== null) {
      const frame = this.seek;
      this.seek = null;
      this.post({ type: 'seek', frame });
    }
  }

  private onMessage(e: MessageEvent): void {
    if (!this.frameEl || e.source !== this.frameEl.contentWindow || !isPageMessage(e.data)) return;
    const msg = e.data;
    if (msg.type === 'ready') {
      this.reset();
      this.events.onReady();
      return;
    }
    const answers = msg.id !== undefined && this.inFlight?.id === msg.id;
    if (answers) {
      window.clearTimeout(this.inFlight!.timer);
      this.inFlight = null;
    }
    if (msg.type === 'done') this.events.onDone(msg.frame, msg.ms);
    else this.events.onError({ phase: msg.phase, message: msg.message, ...(msg.frame !== undefined && { frame: msg.frame }), ...(msg.stack && { stack: msg.stack }) });
    if (answers) this.next();
  }
}
