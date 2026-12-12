import {
  IpcError,
  IpcErrorCode,
  type IpcErrorOptions,
  IpcTimeoutError,
  toIpcError,
} from './errors.js';
import { Operations } from './lifecycle/operations.js';
import {
  buildChannelPrefix,
  DEFAULT_NAMESPACE,
  type RouteTargetWire,
  type ScopeWire,
} from './protocol.js';
import type {
  CallOptions,
  IpcServiceBaseOptions,
  Unsubscribe,
} from './types.js';

let fallbackCounter = 0;

export function generateRequestId(): string {
  const cryptoApi = (
    globalThis as { readonly crypto?: { readonly randomUUID?: () => string } }
  ).crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  fallbackCounter += 1;
  return `ipc_${Date.now().toString(36)}_${fallbackCounter.toString(36)}`;
}

export function parseTargetCallArgs(args: readonly unknown[]): RouteTargetWire {
  if (args.length === 0) {
    throw new IpcError(
      IpcErrorCode.InvalidTarget,
      'to() requires a renderer role or { webContentsId } target',
    );
  }
  const first = args[0];
  if (first && typeof first === 'object' && 'webContentsId' in first) {
    const webContentsId = (first as { readonly webContentsId: unknown })
      .webContentsId;
    if (
      typeof webContentsId !== 'number' ||
      !Number.isInteger(webContentsId) ||
      webContentsId < 0
    ) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'webContentsId must be a non-negative integer',
      );
    }
    return { kind: 'webContentsId', webContentsId };
  }
  if (typeof first !== 'string' && typeof first !== 'number') {
    throw new IpcError(
      IpcErrorCode.InvalidTarget,
      'target role must be a string or number',
    );
  }
  if (args.length >= 2) {
    return { hasKey: true, key: args[1], kind: 'role', role: first };
  }
  return { hasKey: false, kind: 'role', role: first };
}

export function parseScopeCallArgs(args: readonly unknown[]): ScopeWire {
  if (
    args.length === 0 ||
    typeof args[0] !== 'string' ||
    args[0].length === 0
  ) {
    throw new IpcError(
      IpcErrorCode.InvalidTarget,
      'scope() requires a non-empty scope name',
    );
  }
  const name = args[0];
  if (name === 'all') {
    if (args.length >= 2 && args[1] !== undefined) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'The built-in "all" scope does not accept a value argument',
      );
    }
    return { hasValue: false, name: 'all' };
  }
  if (args.length >= 2) {
    return { hasValue: true, name, value: args[1] };
  }
  return { hasValue: false, name };
}

export function mergeCallOptions(
  base: CallOptions | undefined,
  override: CallOptions | undefined,
): CallOptions {
  if (!base) return override ?? {};
  if (!override) return base;
  return {
    signal: override.signal ?? base.signal,
    timeout: override.timeout ?? base.timeout,
  };
}

export interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (error: IpcError) => void;
  channel?: string;
  targetWebContentsId?: number;
  timeout?: ReturnType<typeof setTimeout>;
  cleanup?: () => void;
}

interface OwnedRegistration {
  active: boolean;
  dispose: Unsubscribe;
}

export class BaseIpcService {
  protected readonly prefix: string;
  protected readonly defaultTimeout: number;
  protected readonly onError?: (error: IpcError) => void | PromiseLike<void>;
  protected readonly pendingRequests = new Map<string, PendingRequest>();
  protected isDisposed = false;
  protected readonly incoming = new Operations();

  private readonly ownedRegistrations = new Set<OwnedRegistration>();

  constructor(options?: IpcServiceBaseOptions) {
    const namespace = options?.namespace ?? DEFAULT_NAMESPACE;
    this.prefix = buildChannelPrefix(namespace);
    this.defaultTimeout = options?.requestTimeout ?? 5_000;
    this.onError = options?.onError;
    this.validateTimeout(this.defaultTimeout);
  }

  protected assertActive(): void {
    if (this.isDisposed) {
      throw new IpcError(
        IpcErrorCode.ServiceDisposed,
        'IPC service has been disposed',
      );
    }
  }

  protected generateId(): string {
    return generateRequestId();
  }

  protected resolveTimeout(timeout?: number): number {
    const resolved = timeout ?? this.defaultTimeout;
    this.validateTimeout(resolved);
    return resolved;
  }

  protected createTimeout(
    timeout: number,
    callback: () => void,
  ): ReturnType<typeof setTimeout> | undefined {
    return timeout > 0 ? setTimeout(callback, timeout) : undefined;
  }

  protected addPendingRequest(id: string, request: PendingRequest): void {
    this.assertActive();
    this.pendingRequests.set(id, request);
  }

  protected getPendingRequest(id: string): PendingRequest | undefined {
    return this.pendingRequests.get(id);
  }

  protected resolvePendingRequest(id: string, data: unknown): boolean {
    const pendingRequest = this.takePendingRequest(id);
    if (!pendingRequest) {
      return false;
    }
    pendingRequest.resolve(data);
    return true;
  }

  protected rejectPendingRequest(id: string, error: IpcError): boolean {
    const pendingRequest = this.takePendingRequest(id);
    if (!pendingRequest) {
      return false;
    }
    pendingRequest.reject(error);
    return true;
  }

  protected waitForRequest<T>(
    requestId: string,
    start: () => PromiseLike<T>,
    options: {
      readonly channel: string;
      readonly targetWebContentsId?: number;
      readonly timeout: number;
      readonly signal?: AbortSignal;
      readonly cancel?: () => void;
    },
  ): Promise<T> {
    this.assertActive();
    if (options.signal?.aborted) {
      return Promise.reject(
        this.abortError(
          options.channel,
          undefined,
          options.targetWebContentsId,
          options.signal.reason,
        ),
      );
    }

    return new Promise<T>((resolve, reject) => {
      const timer = this.createTimeout(options.timeout, () => {
        this.rejectPendingRequest(
          requestId,
          this.timeoutError(
            options.channel,
            requestId,
            options.targetWebContentsId,
          ),
        );
      });

      const signal = options.signal;
      const onAbort = signal
        ? () => {
            this.rejectPendingRequest(
              requestId,
              this.abortError(
                options.channel,
                requestId,
                options.targetWebContentsId,
                signal.reason,
              ),
            );
          }
        : undefined;

      if (signal && onAbort) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const cleanup =
        signal && onAbort
          ? () => {
              signal.removeEventListener('abort', onAbort);
            }
          : undefined;

      try {
        this.addPendingRequest(requestId, {
          channel: options.channel,
          cleanup,
          reject: (error) => {
            if (
              error.code === IpcErrorCode.Aborted ||
              error.code === IpcErrorCode.Timeout ||
              error.code === IpcErrorCode.ServiceDisposed
            )
              options.cancel?.();
            reject(error);
          },
          resolve: (value) => {
            resolve(value as T);
          },
          targetWebContentsId: options.targetWebContentsId,
          timeout: timer,
        });
      } catch (error) {
        if (timer) {
          clearTimeout(timer);
        }
        cleanup?.();
        reject(
          toIpcError(error, IpcErrorCode.ProtocolError, {
            channel: options.channel,
            requestId,
            targetWebContentsId: options.targetWebContentsId,
          }),
        );
        return;
      }

      // Register before dispatch. An injected transport may abort or dispose synchronously.
      let promise: PromiseLike<T>;
      try {
        promise = start();
      } catch (error) {
        this.rejectPendingRequest(
          requestId,
          toIpcError(error, IpcErrorCode.ProtocolError, {
            requestId,
            channel: options.channel,
            targetWebContentsId: options.targetWebContentsId,
          }),
        );
        return;
      }
      Promise.resolve(promise).then(
        (value) => {
          this.resolvePendingRequest(requestId, value);
        },
        (error) => {
          this.rejectPendingRequest(
            requestId,
            toIpcError(error, IpcErrorCode.ProtocolError, {
              channel: options.channel,
              requestId,
              targetWebContentsId: options.targetWebContentsId,
            }),
          );
        },
      );
    });
  }

  protected ownRegistration(dispose: Unsubscribe): Unsubscribe {
    const registration: OwnedRegistration = {
      active: true,
      dispose,
    };
    this.ownedRegistrations.add(registration);
    return () => {
      this.releaseRegistration(registration);
    };
  }

  protected reportError(error: unknown, options?: IpcErrorOptions): void {
    const ipcError = toIpcError(error, IpcErrorCode.ProtocolError, options);
    if (this.onError) {
      try {
        const result = this.onError(ipcError);
        Promise.resolve(result).catch((callbackError) => {
          this.reportOnErrorFailure(callbackError, ipcError);
        });
        return;
      } catch (callbackError) {
        this.reportOnErrorFailure(callbackError, ipcError);
        return;
      }
    }
    this.logError(ipcError);
  }

  protected timeoutError(
    channel: string,
    requestId?: string,
    targetWebContentsId?: number,
  ): IpcTimeoutError {
    return new IpcTimeoutError('IPC request timed out', {
      channel,
      requestId,
      targetWebContentsId,
    });
  }

  protected abortError(
    channel: string,
    requestId?: string,
    targetWebContentsId?: number,
    cause?: unknown,
  ): IpcError {
    return new IpcError(IpcErrorCode.Aborted, 'IPC request was aborted', {
      cause,
      channel,
      requestId,
      targetWebContentsId,
    });
  }

  protected validateTimeout(timeout: number): void {
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'request timeout must be a finite number greater than or equal to 0',
      );
    }
  }

  private takePendingRequest(id: string): PendingRequest | undefined {
    const pendingRequest = this.pendingRequests.get(id);
    if (!pendingRequest) {
      return undefined;
    }
    this.pendingRequests.delete(id);
    if (pendingRequest.timeout) {
      clearTimeout(pendingRequest.timeout);
    }
    try {
      pendingRequest.cleanup?.();
    } catch (error) {
      this.reportError(error, {
        channel: pendingRequest.channel,
        requestId: id,
        targetWebContentsId: pendingRequest.targetWebContentsId,
      });
    }
    return pendingRequest;
  }

  private dropAllPendingRequests(): void {
    for (const id of Array.from(this.pendingRequests.keys())) {
      const pendingRequest = this.pendingRequests.get(id);
      this.rejectPendingRequest(
        id,
        new IpcError(
          IpcErrorCode.ServiceDisposed,
          'IPC service has been disposed',
          {
            channel: pendingRequest?.channel,
            requestId: id,
            targetWebContentsId: pendingRequest?.targetWebContentsId,
          },
        ),
      );
    }
  }

  private releaseRegistration(registration: OwnedRegistration): void {
    if (!registration.active) {
      return;
    }
    registration.active = false;
    this.ownedRegistrations.delete(registration);
    registration.dispose();
  }

  private disposeOwnedRegistrations(): void {
    for (const registration of Array.from(this.ownedRegistrations)) {
      try {
        this.releaseRegistration(registration);
      } catch (error) {
        this.reportError(error);
      }
    }
  }

  private reportOnErrorFailure(
    callbackError: unknown,
    ipcError: IpcError,
  ): void {
    console.warn(
      `[electron-ipc-service] onError failed: ${String(callbackError)}`,
    );
    this.logError(ipcError);
  }

  private logError(error: IpcError): void {
    console.warn(`[electron-ipc-service] ${error.code}: ${error.message}`);
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.incoming.close(IpcErrorCode.ServiceDisposed);
    this.disposeOwnedRegistrations();
    this.dropAllPendingRequests();
  }
}
