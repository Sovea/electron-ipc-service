import type { IpcRendererEvent } from 'electron';
import {
  BaseIpcService,
  mergeCallOptions,
  parseScopeCallArgs,
  parseTargetCallArgs,
} from './base.js';
import {
  IpcError,
  IpcErrorCode,
  serializeIpcError,
  toIpcError,
} from './errors.js';
import type { Operation } from './lifecycle/operations.js';
import { safeClosePort } from './port.js';
import {
  errorResponse,
  IPC_PROTOCOL_VERSION,
  isCallId,
  isEventMetadata,
  isIncomingPortConnectPayload,
  isPortAcceptPayload,
  isRequestMetadata,
  type MainConnectPayload,
  mainCancelChannel,
  mainEventChannel,
  mainPortChannel,
  mainRequestChannel,
  type RoutedBroadcastPayload,
  type RoutedConnectPayload,
  type RoutedInvokePayload,
  type RoutedReplyMessage,
  type RoutedSendPayload,
  type RouteTargetWire,
  rendererCancelChannel,
  rendererEventChannel,
  rendererPortChannel,
  rendererRequestChannel,
  type ScopeWire,
  successResponse,
  systemChannel,
  unwrapResponse,
} from './protocol.js';
import type {
  CallOptions,
  IpcRendererLike,
  PreloadServiceOptions,
  RendererConnectContext,
  RendererEventContext,
  RendererMessagePort,
  RendererRequestContext,
  Unsubscribe,
} from './types.js';

const requestHandlerOwners = new WeakMap<
  IpcRendererLike,
  Map<string, symbol>
>();

function getOwnerMap(ipcRenderer: IpcRendererLike): Map<string, symbol> {
  let owners = requestHandlerOwners.get(ipcRenderer);
  if (!owners) {
    owners = new Map();
    requestHandlerOwners.set(ipcRenderer, owners);
  }
  return owners;
}

interface PendingPortAccept {
  port?: RendererMessagePort;
  settled: boolean;
  readonly resolvePort: (port: RendererMessagePort) => void;
  readonly rejectPort: (error: IpcError) => void;
}

export class PreloadIpcServiceImpl extends BaseIpcService {
  private readonly ipcRenderer: IpcRendererLike;
  private readonly ownerMap: Map<string, symbol>;
  private readonly pendingPortAccepts = new Map<string, PendingPortAccept>();
  private portAcceptRegistered = false;
  private releaseCancelListener?: Unsubscribe;

  private async runIncoming<T>(
    id: string,
    timeout: number,
    execute: (operation: Operation) => Promise<T>,
  ): Promise<T> {
    this.assertActive();
    if (!this.releaseCancelListener) {
      const channel = rendererCancelChannel(this.prefix);
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (isCallId(payload)) this.incoming.cancel(payload.requestId);
      };
      this.ipcRenderer.on(channel, listener);
      this.releaseCancelListener = this.ownRegistration(() => {
        this.releaseCancelListener = undefined;
        this.ipcRenderer.off(channel, listener);
      });
    }
    try {
      return await this.incoming.run(id, timeout, execute);
    } finally {
      if (this.incoming.size === 0) this.releaseCancelListener?.();
    }
  }

  private cancelCall(requestId: string) {
    try {
      this.ipcRenderer.send(mainCancelChannel(this.prefix), {
        version: IPC_PROTOCOL_VERSION,
        requestId,
      });
    } catch {
      /* The document may already be gone. */
    }
  }

  constructor(
    options: PreloadServiceOptions = {},
    defaultIpcRenderer?: IpcRendererLike,
  ) {
    super(options);
    const ipcRenderer = options.ipcRenderer ?? defaultIpcRenderer;
    if (!ipcRenderer) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Electron ipcRenderer is unavailable. Call createService() inside an Electron preload script or provide options.ipcRenderer.',
      );
    }
    this.ipcRenderer = ipcRenderer;
    this.ownerMap = getOwnerMap(ipcRenderer);
  }

  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    return this.invokeMain(channel, args, undefined);
  }

  send(channel: string, ...args: unknown[]): void {
    this.assertActive();
    this.sendMessage(mainEventChannel(this.prefix, channel), channel, ...args);
  }

  connect(channel: string, ...args: unknown[]): Promise<RendererMessagePort> {
    return this.connectMain(channel, args, undefined);
  }

  to(...args: unknown[]) {
    return this.createTargetHandle(parseTargetCallArgs(args), undefined);
  }

  with(callOptions: CallOptions) {
    return this.createCallHandle(callOptions);
  }

  broadcast(channel: string, ...args: unknown[]): void {
    this.sendBroadcast(channel, { hasValue: false, name: 'all' }, args);
  }

  scope(...args: unknown[]) {
    const scopeWire = parseScopeCallArgs(args);
    return {
      broadcast: (channel: string, ...eventArgs: unknown[]): void => {
        this.sendBroadcast(channel, scopeWire, eventArgs);
      },
    };
  }

  handle(
    channel: string,
    listener: (context: RendererRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererRequestChannel(this.prefix, channel);
    const wrapped = this.wrapRequestListener(channel, listener);
    return this.registerRequestHandler(
      channel,
      ipcChannel,
      () => {
        this.ipcRenderer.on(ipcChannel, wrapped);
      },
      () => {
        this.ipcRenderer.off(ipcChannel, wrapped);
      },
    );
  }

  handleOnce(
    channel: string,
    listener: (context: RendererRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererRequestChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = this.wrapRequestListener(channel, listener, () => {
      unsubscribe();
    });
    unsubscribe = this.registerRequestHandler(
      channel,
      ipcChannel,
      () => {
        this.ipcRenderer.on(ipcChannel, wrapped);
      },
      () => {
        this.ipcRenderer.off(ipcChannel, wrapped);
      },
    );
    return unsubscribe;
  }

  on(
    channel: string,
    listener: (context: RendererEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererEventChannel(this.prefix, channel);
    const wrapped = this.wrapEventListener(channel, listener);
    this.ipcRenderer.on(ipcChannel, wrapped);
    return this.ownRegistration(() => {
      this.ipcRenderer.off(ipcChannel, wrapped);
    });
  }

  once(
    channel: string,
    listener: (context: RendererEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererEventChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = this.wrapEventListener(channel, listener, () => {
      unsubscribe();
    });
    this.ipcRenderer.on(ipcChannel, wrapped);
    unsubscribe = this.ownRegistration(() => {
      this.ipcRenderer.off(ipcChannel, wrapped);
    });
    return unsubscribe;
  }

  onConnect(
    channel: string,
    listener: (
      context: RendererConnectContext,
      port: RendererMessagePort,
      ...args: unknown[]
    ) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererPortChannel(this.prefix, channel);
    const wrapped = this.wrapConnectListener(channel, listener);
    return this.registerRequestHandler(
      channel,
      ipcChannel,
      () => {
        this.ipcRenderer.on(ipcChannel, wrapped);
      },
      () => {
        this.ipcRenderer.off(ipcChannel, wrapped);
      },
    );
  }

  onConnectOnce(
    channel: string,
    listener: (
      context: RendererConnectContext,
      port: RendererMessagePort,
      ...args: unknown[]
    ) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = rendererPortChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = this.wrapConnectListener(channel, listener, () => {
      unsubscribe();
    });
    unsubscribe = this.registerRequestHandler(
      channel,
      ipcChannel,
      () => {
        this.ipcRenderer.on(ipcChannel, wrapped);
      },
      () => {
        this.ipcRenderer.off(ipcChannel, wrapped);
      },
    );
    return unsubscribe;
  }

  override dispose(): void {
    if (this.isDisposed) {
      return;
    }
    for (const [connectionId, pending] of Array.from(
      this.pendingPortAccepts.entries(),
    )) {
      this.pendingPortAccepts.delete(connectionId);
      pending.settled = true;
      safeClosePort(pending.port);
      pending.rejectPort(
        new IpcError(
          IpcErrorCode.ServiceDisposed,
          'IPC service has been disposed',
          { requestId: connectionId },
        ),
      );
    }
    super.dispose();
  }

  private createCallHandle(callOptions: CallOptions) {
    return {
      connect: (
        channel: string,
        ...args: unknown[]
      ): Promise<RendererMessagePort> =>
        this.connectMain(channel, args, callOptions),
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
        this.invokeMain(channel, args, callOptions),
      to: (...args: unknown[]) =>
        this.createTargetHandle(parseTargetCallArgs(args), callOptions),
      with: (override: CallOptions) =>
        this.createCallHandle(mergeCallOptions(callOptions, override)),
    };
  }

  private createTargetHandle(
    target: RouteTargetWire,
    callOptions: CallOptions | undefined,
  ) {
    return {
      connect: (
        channel: string,
        ...args: unknown[]
      ): Promise<RendererMessagePort> =>
        this.connectTarget(target, channel, args, callOptions),
      invoke: (channel: string, ...args: unknown[]): Promise<unknown> =>
        this.invokeTarget(target, channel, args, callOptions),
      send: (channel: string, ...args: unknown[]): void => {
        this.assertActive();
        const payload: RoutedSendPayload = {
          args,
          channel,
          target,
          version: IPC_PROTOCOL_VERSION,
        };
        this.sendMessage(
          systemChannel(this.prefix, 'send-to'),
          channel,
          payload,
        );
      },
      with: (override: CallOptions) =>
        this.createTargetHandle(
          target,
          mergeCallOptions(callOptions, override),
        ),
    };
  }

  private ensurePortAcceptListener(): void {
    if (this.portAcceptRegistered) {
      return;
    }
    this.portAcceptRegistered = true;
    const ipcChannel = systemChannel(this.prefix, 'port-accept');
    const listener = (event: IpcRendererEvent, payload: unknown) => {
      const port = event.ports?.[0];
      if (!isPortAcceptPayload(payload)) {
        safeClosePort(port);
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            'Received an invalid IPC port-accept message',
          ),
        );
        return;
      }

      const pending = this.pendingPortAccepts.get(payload.connectionId);
      if (!pending || pending.settled || pending.port) {
        safeClosePort(port);
        return;
      }

      if (!port) {
        pending.settled = true;
        this.pendingPortAccepts.delete(payload.connectionId);
        pending.rejectPort(
          new IpcError(
            IpcErrorCode.ProtocolError,
            'IPC port-accept message did not include a MessagePort',
            { requestId: payload.connectionId },
          ),
        );
        return;
      }

      pending.port = port;
      pending.resolvePort(port);
    };

    this.ipcRenderer.on(ipcChannel, listener);
    this.ownRegistration(() => {
      this.portAcceptRegistered = false;
      this.ipcRenderer.off(ipcChannel, listener);
    });
  }

  private connectMain(
    channel: string,
    args: readonly unknown[],
    callOptions: CallOptions | undefined,
  ): Promise<RendererMessagePort> {
    return this.performConnect(
      channel,
      (connectionId, timeout) => ({
        ipcChannel: mainPortChannel(this.prefix, channel),
        payload: {
          args,
          connectionId,
          timeout,
          version: IPC_PROTOCOL_VERSION,
        } satisfies MainConnectPayload,
      }),
      callOptions,
      undefined,
    );
  }

  private connectTarget(
    target: RouteTargetWire,
    channel: string,
    args: readonly unknown[],
    callOptions: CallOptions | undefined,
  ): Promise<RendererMessagePort> {
    const targetWebContentsId =
      target.kind === 'webContentsId' ? target.webContentsId : undefined;
    return this.performConnect(
      channel,
      (connectionId, timeout) => ({
        ipcChannel: systemChannel(this.prefix, 'connect-to'),
        payload: {
          args,
          channel,
          connectionId,
          target,
          timeout,
          version: IPC_PROTOCOL_VERSION,
        } satisfies RoutedConnectPayload,
      }),
      callOptions,
      targetWebContentsId,
    );
  }

  private async performConnect(
    channel: string,
    buildRequest: (
      connectionId: string,
      timeout: number,
    ) => { readonly ipcChannel: string; readonly payload: unknown },
    callOptions: CallOptions | undefined,
    targetWebContentsId: number | undefined,
  ): Promise<RendererMessagePort> {
    this.assertActive();
    const timeout = this.resolveTimeout(callOptions?.timeout);
    if (callOptions?.signal?.aborted) {
      throw this.abortError(
        channel,
        undefined,
        targetWebContentsId,
        callOptions.signal.reason,
      );
    }

    this.ensurePortAcceptListener();
    const connectionId = this.generateId();

    let resolvePort!: (port: RendererMessagePort) => void;
    let rejectPort!: (error: IpcError) => void;
    const portPromise = new Promise<RendererMessagePort>((resolve, reject) => {
      resolvePort = resolve;
      rejectPort = reject;
    });
    portPromise.catch(() => {});

    const pending: PendingPortAccept = {
      rejectPort,
      resolvePort,
      settled: false,
    };
    this.pendingPortAccepts.set(connectionId, pending);

    try {
      const { ipcChannel, payload } = buildRequest(connectionId, timeout);
      const port = await this.waitForRequest(
        connectionId,
        async () => {
          const invokePromise = this.ipcRenderer
            .invoke(ipcChannel, payload)
            .then((response) =>
              unwrapResponse(response, { channel, requestId: connectionId }),
            );
          const [, delivered] = await Promise.all([invokePromise, portPromise]);
          return delivered;
        },
        {
          cancel: () => this.cancelCall(connectionId),
          channel,
          signal: callOptions?.signal,
          targetWebContentsId,
          timeout,
        },
      );
      pending.settled = true;
      this.pendingPortAccepts.delete(connectionId);
      return port;
    } catch (error) {
      const failure = toIpcError(error, IpcErrorCode.ProtocolError, {
        channel,
        requestId: connectionId,
        targetWebContentsId,
      });
      if (!pending.settled) {
        pending.settled = true;
        this.pendingPortAccepts.delete(connectionId);
        safeClosePort(pending.port);
        pending.rejectPort(failure);
      }
      throw failure;
    }
  }

  private async invokeMain(
    channel: string,
    args: readonly unknown[],
    callOptions: CallOptions | undefined,
  ): Promise<unknown> {
    this.assertActive();
    const timeout = this.resolveTimeout(callOptions?.timeout);
    if (callOptions?.signal?.aborted) {
      throw this.abortError(
        channel,
        undefined,
        undefined,
        callOptions.signal.reason,
      );
    }
    const requestId = this.generateId();
    try {
      const operation = () =>
        this.ipcRenderer
          .invoke(mainRequestChannel(this.prefix, channel), {
            requestId,
            args,
            timeout,
            version: IPC_PROTOCOL_VERSION,
          })
          .then((response) => unwrapResponse(response, { channel }));
      return await this.waitForRequest(requestId, operation, {
        cancel: () => this.cancelCall(requestId),
        channel,
        signal: callOptions?.signal,
        timeout,
      });
    } catch (error) {
      throw toIpcError(error, IpcErrorCode.ProtocolError, { channel });
    }
  }

  private async invokeTarget(
    target: RouteTargetWire,
    channel: string,
    args: readonly unknown[],
    callOptions: CallOptions | undefined,
  ): Promise<unknown> {
    this.assertActive();
    const timeout = this.resolveTimeout(callOptions?.timeout);
    const targetWebContentsId =
      target.kind === 'webContentsId' ? target.webContentsId : undefined;
    if (callOptions?.signal?.aborted) {
      throw this.abortError(
        channel,
        undefined,
        targetWebContentsId,
        callOptions.signal.reason,
      );
    }
    const requestId = this.generateId();
    const payload: RoutedInvokePayload = {
      requestId,
      args,
      channel,
      target,
      timeout,
      version: IPC_PROTOCOL_VERSION,
    };
    try {
      const operation = () =>
        this.ipcRenderer
          .invoke(systemChannel(this.prefix, 'invoke-to'), payload)
          .then((response) => unwrapResponse(response, { channel }));
      return await this.waitForRequest(requestId, operation, {
        cancel: () => this.cancelCall(requestId),
        channel,
        signal: callOptions?.signal,
        targetWebContentsId,
        timeout,
      });
    } catch (error) {
      throw toIpcError(error, IpcErrorCode.ProtocolError, {
        channel,
        targetWebContentsId,
      });
    }
  }

  private sendBroadcast(
    channel: string,
    scope: ScopeWire,
    args: readonly unknown[],
  ): void {
    this.assertActive();
    const payload: RoutedBroadcastPayload = {
      args,
      channel,
      scope,
      version: IPC_PROTOCOL_VERSION,
    };
    this.sendMessage(systemChannel(this.prefix, 'broadcast'), channel, payload);
  }

  private registerRequestHandler(
    channel: string,
    ipcChannel: string,
    register: () => void,
    dispose: Unsubscribe,
  ): Unsubscribe {
    if (this.ownerMap.has(ipcChannel)) {
      throw new IpcError(
        IpcErrorCode.HandlerAlreadyRegistered,
        `A request handler is already registered for "${channel}"`,
        { channel },
      );
    }
    const owner = Symbol(ipcChannel);
    try {
      register();
    } catch (error) {
      throw new IpcError(
        IpcErrorCode.HandlerAlreadyRegistered,
        `Unable to register request handler for "${channel}"`,
        { cause: error, channel },
      );
    }
    this.ownerMap.set(ipcChannel, owner);
    return this.ownRegistration(() => {
      if (this.ownerMap.get(ipcChannel) === owner) {
        this.ownerMap.delete(ipcChannel);
      }
      dispose();
    });
  }

  private sendMessage(
    ipcChannel: string,
    channel: string,
    ...args: unknown[]
  ): void {
    try {
      this.ipcRenderer.send(ipcChannel, ...args);
    } catch (error) {
      throw toIpcError(error, IpcErrorCode.SerializationError, { channel });
    }
  }

  private wrapRequestListener(
    channel: string,
    listener: (context: RendererRequestContext, ...args: unknown[]) => unknown,
    onReceive?: () => void,
  ) {
    return (event: IpcRendererEvent, data: unknown, metadata: unknown) => {
      if (!isRequestMetadata(metadata) || !Array.isArray(data)) {
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            `Received an invalid routed request for "${channel}"`,
            { channel },
          ),
        );
        return;
      }

      void this.runIncoming(
        metadata.requestId,
        metadata.timeout,
        async (op) => {
          onReceive?.();
          const context: RendererRequestContext = {
            channel,
            event,
            kind: 'request',
            source: metadata.source,
            signal: op.signal,
          };
          return op.wait(listener(context, ...data));
        },
      ).then(
        (result) =>
          this.sendReply(metadata.requestId, channel, successResponse(result)),
        (error) =>
          this.sendReply(
            metadata.requestId,
            channel,
            errorResponse(serializeIpcError(error)),
          ),
      );
    };
  }

  private wrapEventListener(
    channel: string,
    listener: (context: RendererEventContext, ...args: unknown[]) => unknown,
    onReceive?: () => void,
  ) {
    return (event: IpcRendererEvent, data: unknown, metadata: unknown) => {
      if (!isEventMetadata(metadata) || !Array.isArray(data)) {
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            `Received an invalid routed event for "${channel}"`,
            { channel },
          ),
        );
        return;
      }

      onReceive?.();
      const context: RendererEventContext = {
        channel,
        delivery: metadata.delivery as RendererEventContext['delivery'],
        event,
        kind: 'event',
        source: metadata.source,
      };

      try {
        Promise.resolve(listener(context, ...data)).catch((error) => {
          this.reportError(error, { channel });
        });
      } catch (error) {
        this.reportError(error, { channel });
      }
    };
  }

  private wrapConnectListener(
    channel: string,
    listener: (
      context: RendererConnectContext,
      port: RendererMessagePort,
      ...args: unknown[]
    ) => unknown,
    onReceive?: () => void,
  ) {
    return (event: IpcRendererEvent, payload: unknown) => {
      const port = event.ports?.[0];
      if (!isIncomingPortConnectPayload(payload)) {
        safeClosePort(port);
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            `Received an invalid port connect request for "${channel}"`,
            { channel },
          ),
        );
        return;
      }

      if (!port) {
        this.sendReply(
          payload.connectionId,
          channel,
          errorResponse(
            serializeIpcError(
              new IpcError(
                IpcErrorCode.ProtocolError,
                `Received a port connect request for "${channel}" without a MessagePort`,
                { channel, requestId: payload.connectionId },
              ),
            ),
          ),
        );
        return;
      }

      void this.runIncoming(
        payload.connectionId,
        payload.timeout,
        async (op) => {
          onReceive?.();
          const context: RendererConnectContext = {
            channel,
            event,
            kind: 'connect',
            source: payload.source,
            signal: op.signal,
          };
          await op.wait(listener(context, port, ...payload.args));
          op.signal.throwIfAborted();
        },
      ).then(
        () =>
          this.sendReply(payload.connectionId, channel, successResponse(true)),
        (error) => {
          safeClosePort(port);
          this.sendReply(
            payload.connectionId,
            channel,
            errorResponse(serializeIpcError(error)),
          );
        },
      );
    };
  }

  private sendReply(
    requestId: string,
    channel: string,
    response: RoutedReplyMessage['response'],
  ): void {
    const ipcChannel = systemChannel(this.prefix, 'reply-to');
    const message: RoutedReplyMessage = {
      requestId,
      response,
      version: IPC_PROTOCOL_VERSION,
    };
    try {
      this.ipcRenderer.send(ipcChannel, message);
    } catch (error) {
      const serializationError = toIpcError(
        error,
        IpcErrorCode.SerializationError,
        { channel, requestId },
      );
      this.reportError(serializationError);
      const fallbackReply: RoutedReplyMessage = {
        requestId,
        response: errorResponse(serializeIpcError(serializationError)),
        version: IPC_PROTOCOL_VERSION,
      };
      try {
        this.ipcRenderer.send(ipcChannel, fallbackReply);
      } catch (fallbackError) {
        this.reportError(fallbackError, { channel, requestId });
      }
    }
  }
}
