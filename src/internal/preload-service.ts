import type { IpcRendererEvent } from 'electron';
import {
  BaseIpcService,
  mergeCallOptions,
  parseScopeCallArgs,
  parseTargetCallArgs,
  withTimeout,
} from './base.js';
import {
  IpcError,
  IpcErrorCode,
  serializeIpcError,
  toIpcError,
} from './errors.js';
import {
  errorResponse,
  IPC_PROTOCOL_VERSION,
  isEventMetadata,
  isRequestMetadata,
  mainEventChannel,
  mainRequestChannel,
  type RoutedBroadcastPayload,
  type RoutedInvokePayload,
  type RoutedReplyMessage,
  type RoutedSendPayload,
  type RouteTargetWire,
  rendererEventChannel,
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
  RendererEventContext,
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

export class PreloadIpcServiceImpl extends BaseIpcService {
  private readonly ipcRenderer: IpcRendererLike;
  private readonly ownerMap: Map<string, symbol>;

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
        this.ipcRenderer.once(ipcChannel, wrapped);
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
    this.ipcRenderer.once(ipcChannel, wrapped);
    unsubscribe = this.ownRegistration(() => {
      this.ipcRenderer.off(ipcChannel, wrapped);
    });
    return unsubscribe;
  }

  private createCallHandle(callOptions: CallOptions) {
    return {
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
    try {
      const operation = this.ipcRenderer
        .invoke(mainRequestChannel(this.prefix, channel), ...args)
        .then((response) => unwrapResponse(response, { channel }));
      return await this.waitForRequest(operation, {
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
    const payload: RoutedInvokePayload = {
      args,
      channel,
      target,
      timeout,
      version: IPC_PROTOCOL_VERSION,
    };
    try {
      const operation = this.ipcRenderer
        .invoke(systemChannel(this.prefix, 'invoke-to'), payload)
        .then((response) => unwrapResponse(response, { channel }));
      return await this.waitForRequest(operation, {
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
      onReceive?.();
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

      const context: RendererRequestContext = {
        channel,
        event,
        kind: 'request',
        source: metadata.source,
      };

      void (async () => {
        try {
          const result = await withTimeout(
            Promise.resolve().then(() => listener(context, ...data)),
            metadata.timeout,
            () => this.timeoutError(channel, metadata.requestId),
          );
          this.sendReply(metadata.requestId, channel, successResponse(result));
        } catch (error) {
          this.sendReply(
            metadata.requestId,
            channel,
            errorResponse(serializeIpcError(error)),
          );
        }
      })();
    };
  }

  private wrapEventListener(
    channel: string,
    listener: (context: RendererEventContext, ...args: unknown[]) => unknown,
    onReceive?: () => void,
  ) {
    return (event: IpcRendererEvent, data: unknown, metadata: unknown) => {
      onReceive?.();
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
