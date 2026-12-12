import { IpcError, IpcErrorCode, IpcTimeoutError } from '../errors.js';

/** A receiver can release its operation even if application code ignores abort. */
export class Operation {
  private readonly controller = new AbortController();
  readonly signal: AbortSignal = this.controller.signal;
  cancel(reason: IpcError) {
    this.controller.abort(reason);
  }
  wait<T>(work: T | PromiseLike<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const stop = () => reject(this.signal.reason);
      if (this.signal.aborted) stop();
      else this.signal.addEventListener('abort', stop, { once: true });
      Promise.resolve(work)
        .then(resolve, reject)
        .finally(() => this.signal.removeEventListener('abort', stop));
    });
  }
}

export class Operations {
  private readonly active = new Map<string, Operation>();
  get size() {
    return this.active.size;
  }
  cancel(key: string) {
    this.active
      .get(key)
      ?.cancel(
        new IpcError(IpcErrorCode.Aborted, 'IPC caller stopped waiting'),
      );
  }
  close(code: IpcErrorCode) {
    for (const op of Array.from(this.active.values()))
      op.cancel(new IpcError(code, 'IPC endpoint closed'));
  }
  async run<T>(
    key: string,
    timeout: number,
    execute: (operation: Operation) => Promise<T>,
  ): Promise<T> {
    if (this.active.has(key))
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Duplicate active IPC request',
      );
    const op = new Operation();
    this.active.set(key, op);
    const timer =
      timeout > 0
        ? setTimeout(() => op.cancel(new IpcTimeoutError()), timeout)
        : undefined;
    try {
      return await execute(op);
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(key);
    }
  }
}
