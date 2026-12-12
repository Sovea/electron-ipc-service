import { IpcError, IpcErrorCode } from '../errors.js';
import type { Operation } from './operations.js';

/** Once is consumed synchronously after authorization. Running work keeps its own lifetime. */
export class Registration {
  private readonly waiting = new Set<Operation>();
  private active = true;
  constructor(private readonly once: boolean) {}
  watch(op: Operation) {
    if (!this.active) throw this.expired();
    this.waiting.add(op);
    return () => this.waiting.delete(op);
  }
  claim(unsubscribe: () => void) {
    if (!this.active) throw this.expired();
    if (this.once) unsubscribe();
  }
  close() {
    this.active = false;
    for (const op of Array.from(this.waiting)) op.cancel(this.expired());
    this.waiting.clear();
  }
  private expired() {
    return new IpcError(
      IpcErrorCode.ProtocolError,
      'IPC handler is no longer registered',
    );
  }
}
