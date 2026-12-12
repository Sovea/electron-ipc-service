import { generateRequestId } from './base.js';
import {
  IpcError,
  IpcErrorCode,
  type IpcErrorOptions,
  IpcTimeoutError,
  serializeIpcError,
  toIpcError,
} from './errors.js';
import { Operations } from './lifecycle/operations.js';
import {
  errorResponse,
  type IpcResponse,
  isIpcResponse,
  successResponse,
  unwrapResponse,
} from './protocol.js';
import type {
  IpcPort,
  PortCallOptions,
  PortCloseEvent,
  PortContract,
  PortEventContext,
  PortRequestContext,
  PortRole,
  RawMessagePort,
  Unsubscribe,
  ValidatePortContract,
  WrapPortOptions,
} from './types.js';

const PORT_ENVELOPE_MARKER = '__sovea_ipc_port__' as const;
const PORT_PROTOCOL_VERSION = 1 as const;

type PortFrame =
  | {
      readonly [PORT_ENVELOPE_MARKER]: typeof PORT_PROTOCOL_VERSION;
      readonly kind: 'cancel';
      readonly requestId: string;
    }
  | {
      readonly [PORT_ENVELOPE_MARKER]: typeof PORT_PROTOCOL_VERSION;
      readonly kind: 'request';
      readonly requestId: string;
      readonly channel: string;
      readonly args: readonly unknown[];
      readonly timeout: number;
    }
  | {
      readonly [PORT_ENVELOPE_MARKER]: typeof PORT_PROTOCOL_VERSION;
      readonly kind: 'reply';
      readonly requestId: string;
      readonly response: IpcResponse;
    }
  | {
      readonly [PORT_ENVELOPE_MARKER]: typeof PORT_PROTOCOL_VERSION;
      readonly kind: 'event';
      readonly channel: string;
      readonly args: readonly unknown[];
    }
  | {
      readonly [PORT_ENVELOPE_MARKER]: typeof PORT_PROTOCOL_VERSION;
      readonly kind: 'close';
      readonly reason?: string;
    };

interface RuntimeMessageEvent {
  readonly data?: unknown;
  readonly ports?: readonly RawMessagePort[];
}

interface RuntimeRawPort {
  postMessage(message: unknown, transfer?: unknown[]): void;
  addEventListener?(
    type: string,
    listener: (event: RuntimeMessageEvent) => void,
  ): void;
  removeEventListener?(
    type: string,
    listener: (event: RuntimeMessageEvent) => void,
  ): void;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(
    event: string,
    listener: (...args: unknown[]) => void,
  ): unknown;
  start(): void;
  close(): void;
}

interface PendingPortRequest {
  readonly channel: string;
  readonly resolve: (response: IpcResponse) => void;
  readonly reject: (error: IpcError) => void;
  readonly timeout?: ReturnType<typeof setTimeout>;
  readonly cleanup?: Unsubscribe;
}

interface EventListenerEntry {
  readonly fn: (context: PortEventContext, ...args: unknown[]) => unknown;
  readonly once: boolean;
}

interface RequestHandlerEntry {
  readonly fn: (context: PortRequestContext, ...args: unknown[]) => unknown;
  readonly once: boolean;
}

function mergePortCallOptions(
  base: PortCallOptions | undefined,
  override: PortCallOptions | undefined,
): PortCallOptions {
  if (!base) return override ?? {};
  if (!override) return base;
  return {
    signal: override.signal ?? base.signal,
    timeout: override.timeout ?? base.timeout,
    transfer: override.transfer ?? base.transfer,
  };
}

function isPortFrame(value: unknown): value is PortFrame {
  if (
    !value ||
    typeof value !== 'object' ||
    !(PORT_ENVELOPE_MARKER in value) ||
    (value as Record<string, unknown>)[PORT_ENVELOPE_MARKER] !==
      PORT_PROTOCOL_VERSION ||
    !('kind' in value)
  ) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  switch (candidate.kind) {
    case 'request':
      return (
        typeof candidate.requestId === 'string' &&
        candidate.requestId.length > 0 &&
        typeof candidate.channel === 'string' &&
        candidate.channel.length > 0 &&
        Array.isArray(candidate.args) &&
        typeof candidate.timeout === 'number' &&
        Number.isFinite(candidate.timeout) &&
        candidate.timeout >= 0
      );
    case 'cancel':
      return (
        typeof candidate.requestId === 'string' &&
        candidate.requestId.length > 0
      );
    case 'reply':
      return (
        typeof candidate.requestId === 'string' &&
        candidate.requestId.length > 0 &&
        isIpcResponse(candidate.response)
      );
    case 'event':
      return (
        typeof candidate.channel === 'string' &&
        candidate.channel.length > 0 &&
        Array.isArray(candidate.args)
      );
    case 'close':
      return (
        candidate.reason === undefined || typeof candidate.reason === 'string'
      );
    default:
      return false;
  }
}

export function safeClosePort(port: unknown): void {
  if (
    port &&
    typeof port === 'object' &&
    'close' in port &&
    typeof (port as { close?: unknown }).close === 'function'
  ) {
    try {
      (port as { close(): void }).close();
    } catch {
      // Ignore errors when closing already-closed or transferred ports.
    }
  }
}

class IpcPortImpl {
  readonly raw: RawMessagePort;

  private readonly port: RuntimeRawPort;
  private readonly defaultTimeout: number;
  private readonly onError?: (error: IpcError) => void | PromiseLike<void>;
  private readonly requestHandlers = new Map<string, RequestHandlerEntry>();
  private readonly eventListeners = new Map<string, EventListenerEntry[]>();
  private readonly incoming = new Operations();
  private readonly pendingRequests = new Map<string, PendingPortRequest>();
  private readonly closeListeners = new Set<(event: PortCloseEvent) => void>();
  private readonly bufferedMessages: RuntimeMessageEvent[] = [];

  private started = false;
  private isClosed = false;
  private closeEvent: PortCloseEvent | undefined;
  private readonly detachRawListeners: Unsubscribe;

  constructor(rawPort: RawMessagePort, options: WrapPortOptions = {}) {
    if (!rawPort || typeof rawPort !== 'object') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'wrapPort() requires a MessagePort or MessagePortMain instance',
      );
    }

    const runtimePort = rawPort as unknown as RuntimeRawPort;
    const defaultTimeout = options.requestTimeout ?? 5_000;
    this.validateTimeout(defaultTimeout);

    this.raw = rawPort;
    this.port = runtimePort;
    this.defaultTimeout = defaultTimeout;
    this.onError = options.onError;

    const onMessage = (event: RuntimeMessageEvent) => {
      if (this.isClosed) {
        return;
      }
      if (!this.started) {
        this.bufferedMessages.push(event);
        return;
      }
      this.handleRawMessage(event);
    };
    const onNativeClose = () => {
      this.finalizeClose({ remote: true });
    };

    const cleanupCallbacks: Unsubscribe[] = [];
    const hasDomEvents =
      typeof runtimePort.addEventListener === 'function' &&
      typeof runtimePort.removeEventListener === 'function';

    if (hasDomEvents) {
      runtimePort.addEventListener?.('message', onMessage);
      cleanupCallbacks.push(() => {
        runtimePort.removeEventListener?.('message', onMessage);
      });
    } else if (typeof runtimePort.on === 'function') {
      const nodeListener = (event: unknown) => {
        onMessage(event as RuntimeMessageEvent);
      };
      runtimePort.on('message', nodeListener);
      cleanupCallbacks.push(() => {
        if (typeof runtimePort.off === 'function') {
          runtimePort.off('message', nodeListener);
        } else if (typeof runtimePort.removeListener === 'function') {
          runtimePort.removeListener('message', nodeListener);
        }
      });
    } else {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Provided port does not support addEventListener() or on()',
      );
    }

    if (typeof runtimePort.on === 'function') {
      runtimePort.on('close', onNativeClose);
      cleanupCallbacks.push(() => {
        if (typeof runtimePort.off === 'function') {
          runtimePort.off('close', onNativeClose);
        } else if (typeof runtimePort.removeListener === 'function') {
          runtimePort.removeListener('close', onNativeClose);
        }
      });
    }

    this.detachRawListeners = () => {
      for (const cleanup of cleanupCallbacks.splice(0)) {
        try {
          cleanup();
        } catch {
          // Ignore detach errors on already-closed ports.
        }
      }
    };

    if (options.autoStart !== false) {
      queueMicrotask(() => {
        if (!this.isClosed && !this.started) {
          this.start();
        }
      });
    }
  }

  get closed(): boolean {
    return this.isClosed;
  }

  start(): void {
    if (this.isClosed || this.started) {
      return;
    }
    this.started = true;
    const queued = this.bufferedMessages.splice(0);
    for (const event of queued) {
      if (this.isClosed) {
        break;
      }
      this.handleRawMessage(event);
    }
    if (!this.isClosed) {
      this.port.start();
    }
  }

  with(callOptions: PortCallOptions) {
    return this.createCallHandle(callOptions);
  }

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    return this.invokeWithOptions(channel, args, undefined);
  }

  send(channel: string, ...args: unknown[]): void {
    this.sendWithOptions(channel, args, undefined);
  }

  handle(
    channel: string,
    listener: (context: PortRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    return this.registerRequestHandler(channel, listener, false);
  }

  handleOnce(
    channel: string,
    listener: (context: PortRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    return this.registerRequestHandler(channel, listener, true);
  }

  on(
    channel: string,
    listener: (context: PortEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    return this.registerEventListener(channel, listener, false);
  }

  once(
    channel: string,
    listener: (context: PortEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    return this.registerEventListener(channel, listener, true);
  }

  onClose(listener: (event: PortCloseEvent) => void): Unsubscribe {
    if (this.isClosed && this.closeEvent) {
      try {
        listener(this.closeEvent);
      } catch (error) {
        this.reportError(error);
      }
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  close(reason?: string): void {
    if (this.isClosed) {
      return;
    }
    const frame: PortFrame =
      reason === undefined
        ? { [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION, kind: 'close' }
        : {
            [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
            kind: 'close',
            reason,
          };
    try {
      this.port.postMessage(frame);
    } catch {
      // Ignore best-effort close notification errors.
    }
    this.finalizeClose(
      reason === undefined ? { remote: false } : { reason, remote: false },
    );
  }

  dispose(): void {
    this.close();
  }

  private createCallHandle(callOptions: PortCallOptions) {
    return {
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
        this.invokeWithOptions(channel, args, callOptions),
      send: (channel: string, ...args: unknown[]): void =>
        this.sendWithOptions(channel, args, callOptions),
      with: (override: PortCallOptions) =>
        this.createCallHandle(mergePortCallOptions(callOptions, override)),
    };
  }

  private async invokeWithOptions(
    channel: string,
    args: readonly unknown[],
    callOptions: PortCallOptions | undefined,
  ): Promise<unknown> {
    this.assertOpen(channel);
    this.assertChannelName(channel);
    const timeout = this.resolveTimeout(callOptions?.timeout);
    const signal = callOptions?.signal;
    if (signal?.aborted) {
      throw new IpcError(IpcErrorCode.Aborted, 'IPC request was aborted', {
        cause: signal.reason,
        channel,
      });
    }

    const requestId = generateRequestId();
    const frame: PortFrame = {
      [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
      args,
      channel,
      kind: 'request',
      requestId,
      timeout,
    };

    const response = await new Promise<IpcResponse>((resolve, reject) => {
      const timer =
        timeout > 0
          ? setTimeout(() => {
              this.rejectPending(
                requestId,
                new IpcTimeoutError('IPC request timed out', {
                  channel,
                  requestId,
                }),
              );
            }, timeout)
          : undefined;

      let cleanupSignal: Unsubscribe | undefined;
      if (signal) {
        const onAbort = () => {
          this.rejectPending(
            requestId,
            new IpcError(IpcErrorCode.Aborted, 'IPC request was aborted', {
              cause: signal.reason,
              channel,
              requestId,
            }),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.pendingRequests.set(requestId, {
        channel,
        cleanup: cleanupSignal,
        reject: (error) => {
          reject(error);
          if (
            error.code === IpcErrorCode.Timeout ||
            error.code === IpcErrorCode.Aborted
          ) {
            try {
              this.postFrame(
                {
                  [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
                  kind: 'cancel',
                  requestId,
                },
                undefined,
                { channel, requestId },
              );
            } catch {
              /* Remote close can race cancellation. */
            }
          }
        },
        resolve,
        timeout: timer,
      });

      try {
        this.postFrame(frame, callOptions?.transfer, { channel, requestId });
      } catch (error) {
        this.rejectPending(
          requestId,
          toIpcError(error, IpcErrorCode.SerializationError, {
            channel,
            requestId,
          }),
        );
      }
    });

    return unwrapResponse(response, { channel, requestId });
  }

  private sendWithOptions(
    channel: string,
    args: readonly unknown[],
    callOptions: PortCallOptions | undefined,
  ): void {
    this.assertOpen(channel);
    this.assertChannelName(channel);
    const frame: PortFrame = {
      [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
      args,
      channel,
      kind: 'event',
    };
    this.postFrame(frame, callOptions?.transfer, { channel });
  }

  private registerRequestHandler(
    channel: string,
    listener: (context: PortRequestContext, ...args: unknown[]) => unknown,
    once: boolean,
  ): Unsubscribe {
    this.assertOpen(channel);
    this.assertChannelName(channel);
    if (this.requestHandlers.has(channel)) {
      throw new IpcError(
        IpcErrorCode.HandlerAlreadyRegistered,
        `A request handler is already registered for "${channel}"`,
        { channel },
      );
    }
    const entry: RequestHandlerEntry = { fn: listener, once };
    this.requestHandlers.set(channel, entry);
    return () => {
      if (this.requestHandlers.get(channel) === entry) {
        this.requestHandlers.delete(channel);
      }
    };
  }

  private registerEventListener(
    channel: string,
    listener: (context: PortEventContext, ...args: unknown[]) => unknown,
    once: boolean,
  ): Unsubscribe {
    this.assertOpen(channel);
    this.assertChannelName(channel);
    const entry: EventListenerEntry = { fn: listener, once };
    let list = this.eventListeners.get(channel);
    if (!list) {
      list = [];
      this.eventListeners.set(channel, list);
    }
    list.push(entry);
    return () => {
      const current = this.eventListeners.get(channel);
      if (!current) return;
      const next = current.filter((item) => item !== entry);
      if (next.length === 0) {
        this.eventListeners.delete(channel);
      } else {
        this.eventListeners.set(channel, next);
      }
    };
  }

  private handleRawMessage(event: RuntimeMessageEvent): void {
    if (this.isClosed) {
      return;
    }
    const data = event?.data;
    if (!isPortFrame(data)) {
      this.reportError(
        new IpcError(
          IpcErrorCode.ProtocolError,
          'Received an invalid IPC port message',
        ),
      );
      return;
    }

    const transferredPorts = Array.isArray(event?.ports) ? event.ports : [];

    switch (data.kind) {
      case 'cancel':
        this.incoming.cancel(data.requestId);
        return;
      case 'close':
        this.finalizeClose(
          data.reason === undefined
            ? { remote: true }
            : { reason: data.reason, remote: true },
        );
        return;

      case 'reply': {
        const pending = this.takePending(data.requestId);
        pending?.resolve(data.response);
        return;
      }

      case 'event': {
        const list = this.eventListeners.get(data.channel);
        if (!list || list.length === 0) {
          return;
        }
        const snapshot = [...list];
        const remaining = list.filter((entry) => !entry.once);
        if (remaining.length === 0) {
          this.eventListeners.delete(data.channel);
        } else {
          this.eventListeners.set(data.channel, remaining);
        }
        const context: PortEventContext = {
          channel: data.channel,
          kind: 'event',
          ports: transferredPorts,
        };
        for (const entry of snapshot) {
          try {
            Promise.resolve(entry.fn(context, ...data.args)).catch((error) => {
              this.reportError(error, { channel: data.channel });
            });
          } catch (error) {
            this.reportError(error, { channel: data.channel });
          }
        }
        return;
      }

      case 'request': {
        const entry = this.requestHandlers.get(data.channel);
        if (!entry) {
          this.sendReply(
            data.requestId,
            data.channel,
            errorResponse(
              serializeIpcError(
                new IpcError(
                  IpcErrorCode.ProtocolError,
                  `No handler registered for "${data.channel}"`,
                  { channel: data.channel, requestId: data.requestId },
                ),
              ),
            ),
          );
          return;
        }
        if (entry.once) {
          this.requestHandlers.delete(data.channel);
        }
        const replyTransfers: unknown[] = [];
        void this.incoming
          .run(data.requestId, data.timeout, async (op) => {
            const context: PortRequestContext = {
              channel: data.channel,
              kind: 'request',
              ports: transferredPorts,
              signal: op.signal,
              transfer(...items: readonly unknown[]) {
                replyTransfers.push(...items);
              },
            };
            return op.wait(entry.fn(context, ...data.args));
          })
          .then(
            (result) =>
              this.sendReply(
                data.requestId,
                data.channel,
                successResponse(result),
                replyTransfers,
              ),
            (error) =>
              this.sendReply(
                data.requestId,
                data.channel,
                errorResponse(serializeIpcError(error)),
              ),
          );
      }
    }
  }

  private sendReply(
    requestId: string,
    channel: string,
    response: IpcResponse,
    transfer?: readonly unknown[],
  ): void {
    if (this.isClosed) {
      return;
    }
    const frame: PortFrame = {
      [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
      kind: 'reply',
      requestId,
      response,
    };
    try {
      this.postFrame(frame, transfer, { channel, requestId });
    } catch (error) {
      const serializationError = toIpcError(
        error,
        IpcErrorCode.SerializationError,
        { channel, requestId },
      );
      this.reportError(serializationError);
      if (this.isClosed) {
        return;
      }
      const fallbackFrame: PortFrame = {
        [PORT_ENVELOPE_MARKER]: PORT_PROTOCOL_VERSION,
        kind: 'reply',
        requestId,
        response: errorResponse(serializeIpcError(serializationError)),
      };
      try {
        this.postFrame(fallbackFrame, undefined, { channel, requestId });
      } catch (fallbackError) {
        this.reportError(fallbackError, { channel, requestId });
      }
    }
  }

  private postFrame(
    frame: PortFrame,
    transfer: readonly unknown[] | undefined,
    errorOptions?: IpcErrorOptions,
  ): void {
    try {
      if (transfer && transfer.length > 0) {
        this.port.postMessage(frame, [...transfer]);
      } else {
        this.port.postMessage(frame);
      }
    } catch (error) {
      throw toIpcError(error, IpcErrorCode.SerializationError, errorOptions);
    }
  }

  private takePending(requestId: string): PendingPortRequest | undefined {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      return undefined;
    }
    this.pendingRequests.delete(requestId);
    if (pending.timeout) {
      clearTimeout(pending.timeout);
    }
    try {
      pending.cleanup?.();
    } catch (error) {
      this.reportError(error, { channel: pending.channel, requestId });
    }
    return pending;
  }

  private rejectPending(requestId: string, error: IpcError): void {
    const pending = this.takePending(requestId);
    pending?.reject(error);
  }

  private finalizeClose(event: PortCloseEvent): void {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;
    this.incoming.close(IpcErrorCode.PortClosed);
    this.closeEvent = event;
    for (const buffered of this.bufferedMessages.splice(0)) {
      if (Array.isArray(buffered.ports)) {
        for (const transferredPort of buffered.ports) {
          safeClosePort(transferredPort);
        }
      }
    }
    this.detachRawListeners();
    safeClosePort(this.port);
    this.requestHandlers.clear();
    this.eventListeners.clear();

    for (const requestId of Array.from(this.pendingRequests.keys())) {
      const pending = this.pendingRequests.get(requestId);
      this.rejectPending(
        requestId,
        new IpcError(
          IpcErrorCode.PortClosed,
          event.reason
            ? `IPC port closed: ${event.reason}`
            : 'IPC port has been closed',
          { channel: pending?.channel, requestId },
        ),
      );
    }

    const listeners = Array.from(this.closeListeners);
    this.closeListeners.clear();
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private assertOpen(channel?: string): void {
    if (this.isClosed) {
      throw new IpcError(IpcErrorCode.PortClosed, 'IPC port has been closed', {
        channel,
      });
    }
  }

  private assertChannelName(channel: unknown): asserts channel is string {
    if (typeof channel !== 'string' || channel.length === 0) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC channel must be a non-empty string',
      );
    }
  }

  private resolveTimeout(timeout?: number): number {
    const resolved = timeout ?? this.defaultTimeout;
    this.validateTimeout(resolved);
    return resolved;
  }

  private validateTimeout(timeout: number): void {
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'request timeout must be a finite number greater than or equal to 0',
      );
    }
  }

  private reportError(error: unknown, options?: IpcErrorOptions): void {
    const ipcError = toIpcError(error, IpcErrorCode.ProtocolError, options);
    if (this.onError) {
      try {
        const result = this.onError(ipcError);
        Promise.resolve(result).catch((callbackError) => {
          console.warn(
            `[electron-ipc-service] onError failed: ${String(callbackError)}`,
          );
          console.warn(
            `[electron-ipc-service] ${ipcError.code}: ${ipcError.message}`,
          );
        });
        return;
      } catch (callbackError) {
        console.warn(
          `[electron-ipc-service] onError failed: ${String(callbackError)}`,
        );
        console.warn(
          `[electron-ipc-service] ${ipcError.code}: ${ipcError.message}`,
        );
        return;
      }
    }
    console.warn(
      `[electron-ipc-service] ${ipcError.code}: ${ipcError.message}`,
    );
  }
}

export function wrapPort<
  Contract extends ValidatePortContract<Contract> = PortContract,
  Role extends PortRole = 'client',
>(rawPort: RawMessagePort, options?: WrapPortOptions): IpcPort<Contract, Role> {
  return new IpcPortImpl(rawPort, options) as unknown as IpcPort<
    Contract,
    Role
  >;
}
