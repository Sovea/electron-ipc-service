import { createRequire } from 'node:module';
import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  MessagePortMain,
} from 'electron';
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
import { safeClosePort } from './port.js';
import {
  errorResponse,
  type IncomingPortConnectPayload,
  IPC_PROTOCOL_VERSION,
  type IpcResponse,
  isMainConnectPayload,
  isReplyMessage,
  isRouteTargetWire,
  isScopeWire,
  mainEventChannel,
  mainPortChannel,
  mainRequestChannel,
  type PortAcceptPayload,
  type RoutedBroadcastPayload,
  type RoutedConnectPayload,
  type RoutedEventMetadata,
  type RoutedInvokePayload,
  type RoutedRequestMetadata,
  type RoutedSendPayload,
  type RouteTargetWire,
  rendererEventChannel,
  rendererPortChannel,
  rendererRequestChannel,
  type ScopeWire,
  successResponse,
  systemChannel,
  toPublicScope,
  unwrapResponse,
} from './protocol.js';
import type {
  AnyBroadcastScopeValue,
  AuthorizeAction,
  AuthorizeContext,
  CallOptions,
  IpcMainLike,
  IpcSource,
  MainConnectContext,
  MainEventContext,
  MainRequestContext,
  MainService,
  MainServiceArgs,
  MainServiceCommonOptions,
  MessageChannelPair,
  RawMessagePort,
  Unsubscribe,
  ValidateIpcSchema,
  WebContentsLike,
  WebContentsLookup,
} from './types.js';

interface ElectronMainApi {
  readonly ipcMain?: IpcMainLike;
  readonly webContents?: WebContentsLookup;
  readonly MessageChannelMain?: new () => MessageChannelPair<RawMessagePort>;
}

function loadElectronMain(): ElectronMainApi | undefined {
  try {
    const req = createRequire(import.meta.url);
    return req('electron') as ElectronMainApi | undefined;
  } catch {
    return undefined;
  }
}

function isMainFrameEvent(
  event: Pick<IpcMainInvokeEvent | IpcMainEvent, 'sender' | 'senderFrame'>,
): boolean {
  const senderFrame = event.senderFrame;
  const mainFrame = (
    event.sender as { readonly mainFrame?: unknown } | undefined
  )?.mainFrame;
  if (!senderFrame || !mainFrame) {
    return false;
  }
  return senderFrame === mainFrame;
}

function toAuthorizeTarget(
  target: RouteTargetWire,
): AuthorizeContext['target'] {
  if (target.kind === 'webContentsId') {
    return { webContentsId: target.webContentsId };
  }
  return target.hasKey
    ? { key: target.key, role: target.role }
    : { role: target.role };
}

type RuntimeTargetResolver =
  | ((role: string | number, key?: unknown) => number | undefined)
  | Record<
      string | number,
      ((key?: unknown) => number | undefined) | undefined
    >;

type RuntimeScopeResolverContext = {
  readonly channel: string;
  readonly scope: AnyBroadcastScopeValue;
  readonly source: IpcSource;
  readonly event?: IpcMainEvent;
};

type RuntimeScopeResolver =
  | ((ctx: RuntimeScopeResolverContext) => Iterable<number>)
  | Record<string, ((...args: unknown[]) => Iterable<number>) | undefined>;

interface RuntimeMainOptions extends MainServiceCommonOptions {
  readonly resolveTarget?: RuntimeTargetResolver;
  readonly resolveScope?: RuntimeScopeResolver;
}

interface TargetTracker {
  readonly target: WebContentsLike;
  readonly requestIds: Set<string>;
  readonly onDestroyed: () => void;
  readonly onGone: () => void;
  readonly onNavigate: (
    details?: {
      readonly isMainFrame?: boolean;
      readonly isSameDocument?: boolean;
    },
    url?: string,
    isInPlace?: boolean,
    isMainFrame?: boolean,
  ) => void;
}

class MainIpcServiceImpl extends BaseIpcService {
  private readonly ipcMain: IpcMainLike;
  private readonly webContentsLookup: WebContentsLookup;
  private readonly createMessageChannelOption?: () => MessageChannelPair<RawMessagePort>;
  private readonly electronMessageChannelMain?: new () => MessageChannelPair<RawMessagePort>;
  private readonly mainFrameOnly: boolean;
  private readonly authorize?: MainServiceCommonOptions['authorize'];
  private readonly resolveTargetOption?: RuntimeTargetResolver;
  private readonly resolveScopeOption?: RuntimeScopeResolver;

  private readonly internalDisposers: Unsubscribe[] = [];
  private readonly requestHandlerChannels = new Set<string>();
  private readonly targetRequests = new Map<number, TargetTracker>();
  private replyHandlerRegistered = false;

  constructor(options: RuntimeMainOptions = {}) {
    super(options);
    const electronApi =
      !options.ipcMain || !options.webContents || !options.createMessageChannel
        ? loadElectronMain()
        : undefined;
    const ipcMain = options.ipcMain ?? electronApi?.ipcMain;
    const webContentsLookup = options.webContents ?? electronApi?.webContents;
    if (!ipcMain) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Electron ipcMain is unavailable. Call createService() inside Electron Main or provide options.ipcMain.',
      );
    }
    if (!webContentsLookup) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Electron webContents is unavailable. Call createService() inside Electron Main or provide options.webContents.',
      );
    }

    this.ipcMain = ipcMain;
    this.webContentsLookup = webContentsLookup;
    this.createMessageChannelOption = options.createMessageChannel;
    this.electronMessageChannelMain = electronApi?.MessageChannelMain;
    this.mainFrameOnly = options.mainFrameOnly ?? true;
    this.authorize = options.authorize;
    this.resolveTargetOption = options.resolveTarget;
    this.resolveScopeOption = options.resolveScope;

    const allowRendererRouting =
      options.allowRendererRouting ?? options.resolveTarget !== undefined;
    const allowRendererBroadcast =
      options.allowRendererBroadcast ?? options.resolveScope !== undefined;

    try {
      if (allowRendererRouting) {
        this.ensureReplyHandler();
        this.internalDisposers.push(this.installInvokeToHandler());
        this.internalDisposers.push(this.installSendToHandler());
        this.internalDisposers.push(this.installConnectToHandler());
      }
      if (allowRendererBroadcast) {
        this.internalDisposers.push(this.installBroadcastHandler());
      }
    } catch (error) {
      this.disposeInternalHandlers();
      throw error;
    }
  }

  handle(
    channel: string,
    listener: (context: MainRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainRequestChannel(this.prefix, channel);
    const wrapped = async (
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<IpcResponse> => {
      try {
        this.assertMainFrame(event, channel);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'request',
          channel,
          event,
          source,
        });
        const context: MainRequestContext = {
          channel,
          event,
          kind: 'request',
          source,
        };
        return successResponse(await listener(context, ...args));
      } catch (error) {
        return errorResponse(serializeIpcError(error));
      }
    };

    return this.registerRequestHandler(channel, ipcChannel, () => {
      this.ipcMain.handle(ipcChannel, wrapped);
    });
  }

  handleOnce(
    channel: string,
    listener: (context: MainRequestContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainRequestChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = async (
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<IpcResponse> => {
      unsubscribe();
      try {
        this.assertMainFrame(event, channel);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'request',
          channel,
          event,
          source,
        });
        const context: MainRequestContext = {
          channel,
          event,
          kind: 'request',
          source,
        };
        return successResponse(await listener(context, ...args));
      } catch (error) {
        return errorResponse(serializeIpcError(error));
      }
    };

    unsubscribe = this.registerRequestHandler(channel, ipcChannel, () => {
      this.ipcMain.handleOnce(ipcChannel, wrapped);
    });
    return unsubscribe;
  }

  on(
    channel: string,
    listener: (context: MainEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainEventChannel(this.prefix, channel);
    const wrapped = (event: IpcMainEvent, ...args: unknown[]) => {
      this.runAsync(channel, async () => {
        this.assertMainFrame(event, channel);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'event',
          channel,
          event,
          source,
        });
        const context: MainEventContext = {
          channel,
          event,
          kind: 'event',
          source,
        };
        await listener(context, ...args);
      });
    };
    this.ipcMain.on(ipcChannel, wrapped);
    return this.ownRegistration(() => {
      this.ipcMain.off(ipcChannel, wrapped);
    });
  }

  once(
    channel: string,
    listener: (context: MainEventContext, ...args: unknown[]) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainEventChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = (event: IpcMainEvent, ...args: unknown[]) => {
      unsubscribe();
      this.runAsync(channel, async () => {
        this.assertMainFrame(event, channel);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'event',
          channel,
          event,
          source,
        });
        const context: MainEventContext = {
          channel,
          event,
          kind: 'event',
          source,
        };
        await listener(context, ...args);
      });
    };
    this.ipcMain.once(ipcChannel, wrapped);
    unsubscribe = this.ownRegistration(() => {
      this.ipcMain.off(ipcChannel, wrapped);
    });
    return unsubscribe;
  }

  onConnect(
    channel: string,
    listener: (
      context: MainConnectContext,
      port: MessagePortMain,
      ...args: unknown[]
    ) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainPortChannel(this.prefix, channel);
    const wrapped = this.wrapConnectListener(channel, listener);
    return this.registerRequestHandler(channel, ipcChannel, () => {
      this.ipcMain.handle(ipcChannel, wrapped);
    });
  }

  onConnectOnce(
    channel: string,
    listener: (
      context: MainConnectContext,
      port: MessagePortMain,
      ...args: unknown[]
    ) => unknown,
  ): Unsubscribe {
    this.assertActive();
    const ipcChannel = mainPortChannel(this.prefix, channel);
    let unsubscribe: Unsubscribe = () => {};
    const wrapped = this.wrapConnectListener(channel, listener, () => {
      unsubscribe();
    });
    unsubscribe = this.registerRequestHandler(channel, ipcChannel, () => {
      this.ipcMain.handleOnce(ipcChannel, wrapped);
    });
    return unsubscribe;
  }

  to(...args: unknown[]) {
    return this.createTargetHandle(parseTargetCallArgs(args), undefined);
  }

  with(callOptions: CallOptions) {
    return this.createCallHandle(callOptions);
  }

  broadcast(channel: string, ...args: unknown[]): void {
    this.assertActive();
    this.dispatchBroadcast(
      { kind: 'main' },
      channel,
      { hasValue: false, name: 'all' },
      args,
    );
  }

  scope(...args: unknown[]) {
    const scopeWire = parseScopeCallArgs(args);
    return {
      broadcast: (channel: string, ...eventArgs: unknown[]): void => {
        this.assertActive();
        this.dispatchBroadcast({ kind: 'main' }, channel, scopeWire, eventArgs);
      },
    };
  }

  override dispose(): void {
    if (this.isDisposed) {
      return;
    }
    super.dispose();
    this.disposeInternalHandlers();
  }

  private wrapConnectListener(
    channel: string,
    listener: (
      context: MainConnectContext,
      port: MessagePortMain,
      ...args: unknown[]
    ) => unknown,
    onReceive?: () => void,
  ) {
    return async (
      event: IpcMainInvokeEvent,
      payload: unknown,
    ): Promise<IpcResponse> => {
      onReceive?.();
      let port1: RawMessagePort | undefined;
      let port2: RawMessagePort | undefined;
      try {
        this.assertMainFrame(event, channel);
        if (!isMainConnectPayload(payload)) {
          throw new IpcError(
            IpcErrorCode.ProtocolError,
            `Received an invalid port connect payload for "${channel}"`,
            { channel },
          );
        }
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'connect',
          channel,
          event,
          source,
        });
        const pair = this.createMessageChannel(channel);
        port1 = pair.port1;
        port2 = pair.port2;
        const context: MainConnectContext = {
          channel,
          event,
          kind: 'connect',
          source,
        };
        await listener(
          context,
          port2 as unknown as MessagePortMain,
          ...payload.args,
        );
        if (this.isDisposed) {
          throw new IpcError(
            IpcErrorCode.ServiceDisposed,
            'IPC service has been disposed',
            { channel, requestId: payload.connectionId },
          );
        }
        if (event.sender.isDestroyed()) {
          throw new IpcError(
            IpcErrorCode.TargetNotFound,
            `webContents with id ${event.sender.id} was destroyed`,
            {
              channel,
              requestId: payload.connectionId,
              targetWebContentsId: event.sender.id,
            },
          );
        }
        const acceptPayload: PortAcceptPayload = {
          connectionId: payload.connectionId,
          version: IPC_PROTOCOL_VERSION,
        };
        this.postPortToTarget(
          event.sender as unknown as WebContentsLike,
          systemChannel(this.prefix, 'port-accept'),
          acceptPayload,
          port1,
          {
            channel,
            requestId: payload.connectionId,
            targetWebContentsId: event.sender.id,
          },
        );
        port1 = undefined;
        return successResponse(true);
      } catch (error) {
        safeClosePort(port1);
        safeClosePort(port2);
        return errorResponse(serializeIpcError(error));
      }
    };
  }

  private createCallHandle(callOptions: CallOptions) {
    return {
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
      connect: async (
        channel: string,
        ...args: unknown[]
      ): Promise<MessagePortMain> => {
        this.assertActive();
        this.assertChannelName(channel);
        return (await this.dispatchConnect(
          { kind: 'main' },
          channel,
          target,
          args,
          callOptions,
        )) as unknown as MessagePortMain;
      },
      invoke: async (channel: string, ...args: unknown[]): Promise<unknown> => {
        this.assertActive();
        this.assertChannelName(channel);
        const response = await this.dispatchRequest(
          { kind: 'main' },
          channel,
          target,
          args,
          callOptions,
        );
        return unwrapResponse(response, { channel });
      },
      send: (channel: string, ...args: unknown[]): void => {
        this.assertActive();
        this.assertChannelName(channel);
        const resolved = this.resolveTargetWebContents(target, channel);
        const metadata: RoutedEventMetadata = {
          delivery: { kind: 'direct' },
          kind: 'event',
          source: { kind: 'main' },
          version: IPC_PROTOCOL_VERSION,
        };
        this.sendToTarget(
          resolved,
          rendererEventChannel(this.prefix, channel),
          [args, metadata],
          { channel, targetWebContentsId: resolved.id },
        );
      },
      with: (override: CallOptions) =>
        this.createTargetHandle(
          target,
          mergeCallOptions(callOptions, override),
        ),
    };
  }

  private ensureReplyHandler(): void {
    if (this.replyHandlerRegistered) {
      return;
    }
    this.replyHandlerRegistered = true;
    const ipcChannel = systemChannel(this.prefix, 'reply-to');
    const listener = (event: IpcMainEvent, message: unknown) => {
      try {
        this.assertMainFrame(event);
      } catch (error) {
        this.reportError(error);
        return;
      }
      if (!isReplyMessage(message)) {
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            'Received an invalid IPC reply message',
          ),
        );
        return;
      }

      const pendingRequest = this.getPendingRequest(message.requestId);
      if (!pendingRequest) {
        return;
      }
      if (pendingRequest.targetWebContentsId !== event.sender.id) {
        this.reportError(
          new IpcError(
            IpcErrorCode.ProtocolError,
            'IPC reply sender does not match the request target',
            {
              requestId: message.requestId,
              targetWebContentsId: pendingRequest.targetWebContentsId,
            },
          ),
        );
        return;
      }
      this.resolvePendingRequest(message.requestId, message.response);
    };

    this.ipcMain.on(ipcChannel, listener);
    this.internalDisposers.push(() => {
      this.replyHandlerRegistered = false;
      this.ipcMain.off(ipcChannel, listener);
    });
  }

  private installInvokeToHandler(): Unsubscribe {
    const ipcChannel = systemChannel(this.prefix, 'invoke-to');
    const listener = async (
      event: IpcMainInvokeEvent,
      payload: unknown,
    ): Promise<IpcResponse> => {
      try {
        this.assertMainFrame(event);
        const parsed = this.parseRoutedInvokePayload(payload);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'route-request',
          channel: parsed.channel,
          event,
          source,
          target: toAuthorizeTarget(parsed.target),
        });
        return await this.dispatchRequest(
          source,
          parsed.channel,
          parsed.target,
          parsed.args,
          { timeout: parsed.timeout },
        );
      } catch (error) {
        return errorResponse(serializeIpcError(error));
      }
    };

    this.ipcMain.handle(ipcChannel, listener);
    return () => {
      this.ipcMain.removeHandler(ipcChannel);
    };
  }

  private installSendToHandler(): Unsubscribe {
    const ipcChannel = systemChannel(this.prefix, 'send-to');
    const listener = (event: IpcMainEvent, payload: unknown) => {
      const channelHint =
        payload &&
        typeof payload === 'object' &&
        'channel' in payload &&
        typeof payload.channel === 'string'
          ? payload.channel
          : undefined;
      this.runAsync(channelHint, async () => {
        this.assertMainFrame(event, channelHint);
        const parsed = this.parseRoutedSendPayload(payload);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'route-event',
          channel: parsed.channel,
          event,
          source,
          target: toAuthorizeTarget(parsed.target),
        });
        const target = this.resolveTargetWebContents(
          parsed.target,
          parsed.channel,
        );
        const metadata: RoutedEventMetadata = {
          delivery: { kind: 'direct' },
          kind: 'event',
          source,
          version: IPC_PROTOCOL_VERSION,
        };
        this.sendToTarget(
          target,
          rendererEventChannel(this.prefix, parsed.channel),
          [parsed.args, metadata],
          { channel: parsed.channel, targetWebContentsId: target.id },
        );
      });
    };

    this.ipcMain.on(ipcChannel, listener);
    return () => {
      this.ipcMain.off(ipcChannel, listener);
    };
  }

  private installBroadcastHandler(): Unsubscribe {
    const ipcChannel = systemChannel(this.prefix, 'broadcast');
    const listener = (event: IpcMainEvent, payload: unknown) => {
      const channelHint =
        payload &&
        typeof payload === 'object' &&
        'channel' in payload &&
        typeof payload.channel === 'string'
          ? payload.channel
          : undefined;
      this.runAsync(channelHint, async () => {
        this.assertMainFrame(event, channelHint);
        const parsed = this.parseRoutedBroadcastPayload(payload);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'broadcast',
          channel: parsed.channel,
          event,
          scope: toPublicScope(parsed.scope),
          source,
        });
        this.dispatchBroadcast(
          source,
          parsed.channel,
          parsed.scope,
          parsed.args,
          event,
        );
      });
    };

    this.ipcMain.on(ipcChannel, listener);
    return () => {
      this.ipcMain.off(ipcChannel, listener);
    };
  }

  private installConnectToHandler(): Unsubscribe {
    const ipcChannel = systemChannel(this.prefix, 'connect-to');
    const listener = async (
      event: IpcMainInvokeEvent,
      payload: unknown,
    ): Promise<IpcResponse> => {
      let port1: RawMessagePort | undefined;
      try {
        this.assertMainFrame(event);
        const parsed = this.parseRoutedConnectPayload(payload);
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        await this.assertAuthorized({
          action: 'route-connect',
          channel: parsed.channel,
          event,
          source,
          target: toAuthorizeTarget(parsed.target),
        });
        port1 = await this.dispatchConnect(
          source,
          parsed.channel,
          parsed.target,
          parsed.args,
          { timeout: parsed.timeout },
        );
        if (this.isDisposed) {
          throw new IpcError(
            IpcErrorCode.ServiceDisposed,
            'IPC service has been disposed',
            { channel: parsed.channel, requestId: parsed.connectionId },
          );
        }
        if (event.sender.isDestroyed()) {
          throw new IpcError(
            IpcErrorCode.TargetNotFound,
            `webContents with id ${event.sender.id} was destroyed`,
            {
              channel: parsed.channel,
              requestId: parsed.connectionId,
              targetWebContentsId: event.sender.id,
            },
          );
        }
        const acceptPayload: PortAcceptPayload = {
          connectionId: parsed.connectionId,
          version: IPC_PROTOCOL_VERSION,
        };
        this.postPortToTarget(
          event.sender as unknown as WebContentsLike,
          systemChannel(this.prefix, 'port-accept'),
          acceptPayload,
          port1,
          {
            channel: parsed.channel,
            requestId: parsed.connectionId,
            targetWebContentsId: event.sender.id,
          },
        );
        port1 = undefined;
        return successResponse(true);
      } catch (error) {
        safeClosePort(port1);
        return errorResponse(serializeIpcError(error));
      }
    };

    this.ipcMain.handle(ipcChannel, listener);
    return () => {
      this.ipcMain.removeHandler(ipcChannel);
    };
  }

  private dispatchConnect(
    source: IpcSource,
    channel: string,
    targetWire: RouteTargetWire,
    args: readonly unknown[],
    callOptions?: CallOptions,
  ): Promise<RawMessagePort> {
    this.assertActive();
    if (callOptions?.signal?.aborted) {
      return Promise.reject(
        this.abortError(
          channel,
          undefined,
          undefined,
          callOptions.signal.reason,
        ),
      );
    }

    this.ensureReplyHandler();
    const target = this.resolveTargetWebContents(targetWire, channel);
    const targetWebContentsId = target.id;
    const connectionId = this.generateId();
    const timeout = this.resolveTimeout(callOptions?.timeout);
    const { port1, port2 } = this.createMessageChannel(channel);
    const payload: IncomingPortConnectPayload = {
      args,
      connectionId,
      source,
      timeout,
      version: IPC_PROTOCOL_VERSION,
    };

    return new Promise<RawMessagePort>((resolve, reject) => {
      let cleanupTarget: Unsubscribe | undefined;
      let cleanupSignal: Unsubscribe | undefined;

      const timer = this.createTimeout(timeout, () => {
        this.rejectPendingRequest(
          connectionId,
          this.timeoutError(channel, connectionId, targetWebContentsId),
        );
      });

      const signal = callOptions?.signal;
      if (signal) {
        const onAbort = () => {
          this.rejectPendingRequest(
            connectionId,
            this.abortError(
              channel,
              connectionId,
              targetWebContentsId,
              signal.reason,
            ),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      const cleanup = () => {
        cleanupSignal?.();
        cleanupTarget?.();
      };

      try {
        cleanupTarget = this.trackTargetRequest(target, connectionId);
        this.addPendingRequest(connectionId, {
          channel,
          cleanup,
          reject: (error) => {
            safeClosePort(port1);
            reject(error);
          },
          resolve: (data) => {
            try {
              unwrapResponse(data, { channel, requestId: connectionId });
              resolve(port1);
            } catch (error) {
              safeClosePort(port1);
              reject(
                toIpcError(error, IpcErrorCode.ProtocolError, {
                  channel,
                  requestId: connectionId,
                  targetWebContentsId,
                }),
              );
            }
          },
          targetWebContentsId,
          timeout: timer,
        });

        if (target.isDestroyed()) {
          safeClosePort(port2);
          this.rejectPendingRequest(
            connectionId,
            new IpcError(
              IpcErrorCode.TargetNotFound,
              `webContents with id ${targetWebContentsId} was destroyed`,
              { channel, requestId: connectionId, targetWebContentsId },
            ),
          );
          return;
        }

        this.postPortToTarget(
          target,
          rendererPortChannel(this.prefix, channel),
          payload,
          port2,
          { channel, requestId: connectionId, targetWebContentsId },
        );
      } catch (error) {
        safeClosePort(port1);
        safeClosePort(port2);
        cleanup();
        if (timer) {
          clearTimeout(timer);
        }
        const ipcError = toIpcError(error, IpcErrorCode.TargetNotFound, {
          channel,
          requestId: connectionId,
          targetWebContentsId,
        });
        if (this.getPendingRequest(connectionId)) {
          this.rejectPendingRequest(connectionId, ipcError);
        } else {
          reject(ipcError);
        }
      }
    });
  }

  private dispatchRequest(
    source: IpcSource,
    channel: string,
    targetWire: RouteTargetWire,
    args: readonly unknown[],
    callOptions?: CallOptions,
  ): Promise<IpcResponse> {
    this.assertActive();
    if (callOptions?.signal?.aborted) {
      return Promise.reject(
        this.abortError(
          channel,
          undefined,
          undefined,
          callOptions.signal.reason,
        ),
      );
    }

    this.ensureReplyHandler();
    const target = this.resolveTargetWebContents(targetWire, channel);
    const targetWebContentsId = target.id;
    const requestId = this.generateId();
    const timeout = this.resolveTimeout(callOptions?.timeout);
    const metadata: RoutedRequestMetadata = {
      kind: 'request',
      requestId,
      source,
      timeout,
      version: IPC_PROTOCOL_VERSION,
    };

    return new Promise<IpcResponse>((resolve, reject) => {
      let cleanupTarget: Unsubscribe | undefined;
      let cleanupSignal: Unsubscribe | undefined;

      const timer = this.createTimeout(timeout, () => {
        this.rejectPendingRequest(
          requestId,
          this.timeoutError(channel, requestId, targetWebContentsId),
        );
      });

      const signal = callOptions?.signal;
      if (signal) {
        const onAbort = () => {
          this.rejectPendingRequest(
            requestId,
            this.abortError(
              channel,
              requestId,
              targetWebContentsId,
              signal.reason,
            ),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupSignal = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      const cleanup = () => {
        cleanupSignal?.();
        cleanupTarget?.();
      };

      try {
        cleanupTarget = this.trackTargetRequest(target, requestId);
        this.addPendingRequest(requestId, {
          channel,
          cleanup,
          reject,
          resolve: (data) => {
            resolve(data as IpcResponse);
          },
          targetWebContentsId,
          timeout: timer,
        });

        if (target.isDestroyed()) {
          this.rejectPendingRequest(
            requestId,
            new IpcError(
              IpcErrorCode.TargetNotFound,
              `webContents with id ${targetWebContentsId} was destroyed`,
              { channel, requestId, targetWebContentsId },
            ),
          );
          return;
        }

        this.sendToTarget(
          target,
          rendererRequestChannel(this.prefix, channel),
          [args, metadata],
          { channel, requestId, targetWebContentsId },
        );
      } catch (error) {
        cleanup();
        if (timer) {
          clearTimeout(timer);
        }
        const ipcError = toIpcError(error, IpcErrorCode.TargetNotFound, {
          channel,
          requestId,
          targetWebContentsId,
        });
        if (this.getPendingRequest(requestId)) {
          this.rejectPendingRequest(requestId, ipcError);
        } else {
          reject(ipcError);
        }
      }
    });
  }

  private dispatchBroadcast(
    source: IpcSource,
    channel: string,
    scopeWire: ScopeWire,
    args: readonly unknown[],
    event?: IpcMainEvent,
  ): void {
    this.assertChannelName(channel);
    const publicScope = toPublicScope(scopeWire);
    const targetIds = this.resolveScopeTargetIds(
      { channel, event, scope: publicScope, source },
      scopeWire,
    );

    const deliveredTargets = new Set<number>();
    if (source.kind === 'renderer') {
      deliveredTargets.add(source.webContentsId);
    }

    const ipcChannel = rendererEventChannel(this.prefix, channel);
    const metadata: RoutedEventMetadata = {
      delivery: { kind: 'broadcast', scope: publicScope },
      kind: 'event',
      source,
      version: IPC_PROTOCOL_VERSION,
    };

    for (const targetWebContentsId of targetIds) {
      if (
        typeof targetWebContentsId !== 'number' ||
        !Number.isInteger(targetWebContentsId) ||
        targetWebContentsId < 0
      ) {
        this.reportError(
          new IpcError(
            IpcErrorCode.InvalidTarget,
            'Broadcast targets must be non-negative integer webContentsIds',
            { channel },
          ),
        );
        continue;
      }
      if (deliveredTargets.has(targetWebContentsId)) {
        continue;
      }
      deliveredTargets.add(targetWebContentsId);

      const target = this.webContentsLookup.fromId(targetWebContentsId);
      if (!target || target.isDestroyed()) {
        this.reportError(
          new IpcError(
            IpcErrorCode.TargetNotFound,
            `webContents with id ${targetWebContentsId} not found`,
            { channel, targetWebContentsId },
          ),
        );
        continue;
      }

      try {
        this.sendToTarget(target, ipcChannel, [args, metadata], {
          channel,
          targetWebContentsId,
        });
      } catch (error) {
        this.reportError(error, { channel, targetWebContentsId });
      }
    }
  }

  private resolveTargetWebContents(
    target: RouteTargetWire,
    channel: string,
  ): WebContentsLike {
    let targetWebContentsId: number | undefined;
    if (target.kind === 'webContentsId') {
      targetWebContentsId = target.webContentsId;
    } else {
      const resolver = this.resolveTargetOption;
      if (!resolver) {
        throw new IpcError(
          IpcErrorCode.InvalidTarget,
          'resolveTarget is not configured on Main service',
          { channel },
        );
      }
      if (typeof resolver === 'function') {
        targetWebContentsId = target.hasKey
          ? resolver(target.role, target.key)
          : resolver(target.role);
      } else {
        const roleResolver = Object.hasOwn(resolver, target.role)
          ? resolver[target.role]
          : undefined;
        if (typeof roleResolver === 'function') {
          targetWebContentsId = target.hasKey
            ? roleResolver(target.key)
            : roleResolver();
        } else {
          throw new IpcError(
            IpcErrorCode.InvalidTarget,
            `No target resolver configured for renderer role "${String(target.role)}"`,
            { channel },
          );
        }
      }
    }

    if (targetWebContentsId === undefined) {
      throw new IpcError(
        IpcErrorCode.TargetNotFound,
        'Target did not resolve to a webContentsId',
        { channel },
      );
    }
    if (
      typeof targetWebContentsId !== 'number' ||
      !Number.isInteger(targetWebContentsId) ||
      targetWebContentsId < 0
    ) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'Resolved webContentsId must be a non-negative integer',
        { channel },
      );
    }

    const webContents = this.webContentsLookup.fromId(targetWebContentsId);
    if (!webContents || webContents.isDestroyed()) {
      throw new IpcError(
        IpcErrorCode.TargetNotFound,
        `webContents with id ${targetWebContentsId} not found`,
        { channel, targetWebContentsId },
      );
    }
    return webContents;
  }

  private resolveScopeTargetIds(
    context: RuntimeScopeResolverContext,
    scopeWire: ScopeWire,
  ): unknown[] {
    const resolver = this.resolveScopeOption;
    if (!resolver) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'resolveScope is not configured on Main service',
        { channel: context.channel },
      );
    }

    let targets: unknown;
    if (typeof resolver === 'function') {
      targets = resolver(context);
    } else {
      const scopeResolver = Object.hasOwn(resolver, scopeWire.name)
        ? resolver[scopeWire.name]
        : undefined;
      if (typeof scopeResolver === 'function') {
        targets =
          scopeWire.name === 'all' || !scopeWire.hasValue
            ? scopeResolver(context)
            : scopeResolver(scopeWire.value, context);
      } else {
        throw new IpcError(
          IpcErrorCode.InvalidTarget,
          `No broadcast scope resolver configured for "${scopeWire.name}"`,
          { channel: context.channel },
        );
      }
    }

    if (
      !targets ||
      typeof targets !== 'object' ||
      !(Symbol.iterator in targets)
    ) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'resolveScope must return an iterable of webContentsIds',
        { channel: context.channel },
      );
    }

    try {
      return Array.from(targets as Iterable<unknown>);
    } catch (error) {
      throw toIpcError(error, IpcErrorCode.InvalidTarget, {
        channel: context.channel,
      });
    }
  }

  private trackTargetRequest(
    target: WebContentsLike,
    requestId: string,
  ): Unsubscribe {
    let tracker = this.targetRequests.get(target.id);
    if (!tracker) {
      const requestIds = new Set<string>();
      const failAll = (reason: string) => {
        const current = this.targetRequests.get(target.id);
        if (!current) return;
        this.detachTargetTracker(current);
        for (const pendingRequestId of Array.from(requestIds)) {
          this.rejectPendingRequest(
            pendingRequestId,
            new IpcError(IpcErrorCode.TargetNotFound, reason, {
              requestId: pendingRequestId,
              targetWebContentsId: target.id,
            }),
          );
        }
      };

      const onDestroyed = () => {
        failAll(`webContents with id ${target.id} was destroyed`);
      };
      const onGone = () => {
        failAll(`webContents with id ${target.id} exited unexpectedly`);
      };
      const onNavigate: TargetTracker['onNavigate'] = (
        details,
        _url,
        isInPlace,
        isMainFrameArg,
      ) => {
        const isMainFrame =
          typeof details?.isMainFrame === 'boolean'
            ? details.isMainFrame
            : isMainFrameArg !== false;
        const isSameDocument =
          typeof details?.isSameDocument === 'boolean'
            ? details.isSameDocument
            : isInPlace === true;
        if (!isMainFrame || isSameDocument) {
          return;
        }
        failAll(`webContents with id ${target.id} navigated`);
      };

      tracker = { onDestroyed, onGone, onNavigate, requestIds, target };
      this.targetRequests.set(target.id, tracker);
      target.once('destroyed', onDestroyed);
      target.once('render-process-gone', onGone);
      target.on(
        'did-start-navigation',
        onNavigate as (...args: unknown[]) => void,
      );
    }

    tracker.requestIds.add(requestId);

    return () => {
      const current = this.targetRequests.get(target.id);
      if (!current) {
        return;
      }
      current.requestIds.delete(requestId);
      if (current.requestIds.size === 0) {
        this.detachTargetTracker(current);
      }
    };
  }

  private detachTargetTracker(tracker: TargetTracker): void {
    this.targetRequests.delete(tracker.target.id);
    try {
      tracker.target.off('destroyed', tracker.onDestroyed);
      tracker.target.off('render-process-gone', tracker.onGone);
      tracker.target.off(
        'did-start-navigation',
        tracker.onNavigate as (...args: unknown[]) => void,
      );
    } catch {
      // Ignore detach errors on already-destroyed WebContents.
    }
  }

  private sendToTarget(
    target: WebContentsLike,
    ipcChannel: string,
    args: unknown[],
    options: {
      readonly channel: string;
      readonly requestId?: string;
      readonly targetWebContentsId: number;
    },
  ): void {
    try {
      target.send(ipcChannel, ...args);
    } catch (error) {
      throw toIpcError(
        error,
        target.isDestroyed()
          ? IpcErrorCode.TargetNotFound
          : IpcErrorCode.SerializationError,
        options,
      );
    }
  }

  private createMessageChannel(
    channel: string,
  ): MessageChannelPair<RawMessagePort> {
    let pair: MessageChannelPair<RawMessagePort> | undefined;
    if (this.createMessageChannelOption) {
      pair = this.createMessageChannelOption();
    } else if (this.electronMessageChannelMain) {
      pair = new this.electronMessageChannelMain();
    } else {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Electron MessageChannelMain is unavailable. Call createService() inside Electron Main or provide options.createMessageChannel.',
        { channel },
      );
    }
    if (!pair || !pair.port1 || !pair.port2) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'createMessageChannel must return a { port1, port2 } pair',
        { channel },
      );
    }
    return pair;
  }

  private postPortToTarget(
    target: WebContentsLike,
    ipcChannel: string,
    message: unknown,
    port: RawMessagePort,
    options: {
      readonly channel: string;
      readonly requestId?: string;
      readonly targetWebContentsId: number;
    },
  ): void {
    if (typeof target.postMessage !== 'function') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Target webContents.postMessage is unavailable',
        options,
      );
    }
    try {
      target.postMessage(ipcChannel, message, [
        port as unknown as MessagePortMain,
      ]);
    } catch (error) {
      throw toIpcError(
        error,
        target.isDestroyed()
          ? IpcErrorCode.TargetNotFound
          : IpcErrorCode.SerializationError,
        options,
      );
    }
  }

  private registerRequestHandler(
    channel: string,
    ipcChannel: string,
    register: () => void,
  ): Unsubscribe {
    if (this.requestHandlerChannels.has(ipcChannel)) {
      throw new IpcError(
        IpcErrorCode.HandlerAlreadyRegistered,
        `A request handler is already registered for "${channel}"`,
        { channel },
      );
    }
    try {
      register();
    } catch (error) {
      throw new IpcError(
        IpcErrorCode.HandlerAlreadyRegistered,
        `Unable to register request handler for "${channel}"`,
        { cause: error, channel },
      );
    }
    this.requestHandlerChannels.add(ipcChannel);
    return this.ownRegistration(() => {
      this.requestHandlerChannels.delete(ipcChannel);
      this.ipcMain.removeHandler(ipcChannel);
    });
  }

  private assertMainFrame(
    event: IpcMainInvokeEvent | IpcMainEvent,
    channel?: string,
  ): void {
    if (!this.mainFrameOnly) {
      return;
    }
    if (!isMainFrameEvent(event)) {
      throw new IpcError(
        IpcErrorCode.Forbidden,
        'IPC message rejected because sender is not the main frame',
        { channel },
      );
    }
  }

  private async assertAuthorized(context: AuthorizeContext): Promise<void> {
    if (!this.authorize) {
      return;
    }
    const allowed = await this.authorize(context);
    if (!allowed) {
      throw new IpcError(
        IpcErrorCode.Forbidden,
        `IPC ${context.action} on "${context.channel}" was denied`,
        { channel: context.channel },
      );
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

  private parseRoutedInvokePayload(value: unknown): RoutedInvokePayload {
    if (!value || typeof value !== 'object') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC invoke-to payload must be an object',
      );
    }
    const candidate = value as Record<string, unknown>;
    if (candidate.version !== IPC_PROTOCOL_VERSION) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Unsupported IPC protocol version',
      );
    }
    this.assertChannelName(candidate.channel);
    if (!isRouteTargetWire(candidate.target)) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'Invalid IPC route target',
        { channel: candidate.channel },
      );
    }
    if (!Array.isArray(candidate.args)) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC route args must be an array',
        { channel: candidate.channel },
      );
    }
    if (
      typeof candidate.timeout !== 'number' ||
      !Number.isFinite(candidate.timeout) ||
      candidate.timeout < 0
    ) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'request timeout must be a finite number greater than or equal to 0',
        { channel: candidate.channel },
      );
    }
    return candidate as unknown as RoutedInvokePayload;
  }

  private parseRoutedSendPayload(value: unknown): RoutedSendPayload {
    if (!value || typeof value !== 'object') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC send-to payload must be an object',
      );
    }
    const candidate = value as Record<string, unknown>;
    if (candidate.version !== IPC_PROTOCOL_VERSION) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Unsupported IPC protocol version',
      );
    }
    this.assertChannelName(candidate.channel);
    if (!isRouteTargetWire(candidate.target)) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'Invalid IPC route target',
        { channel: candidate.channel },
      );
    }
    if (!Array.isArray(candidate.args)) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC route args must be an array',
        { channel: candidate.channel },
      );
    }
    return candidate as unknown as RoutedSendPayload;
  }

  private parseRoutedBroadcastPayload(value: unknown): RoutedBroadcastPayload {
    if (!value || typeof value !== 'object') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC broadcast payload must be an object',
      );
    }
    const candidate = value as Record<string, unknown>;
    if (candidate.version !== IPC_PROTOCOL_VERSION) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Unsupported IPC protocol version',
      );
    }
    this.assertChannelName(candidate.channel);
    if (!isScopeWire(candidate.scope)) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'Invalid IPC broadcast scope',
        { channel: candidate.channel },
      );
    }
    if (!Array.isArray(candidate.args)) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC broadcast args must be an array',
        { channel: candidate.channel },
      );
    }
    return candidate as unknown as RoutedBroadcastPayload;
  }

  private parseRoutedConnectPayload(value: unknown): RoutedConnectPayload {
    if (!value || typeof value !== 'object') {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC connect-to payload must be an object',
      );
    }
    const candidate = value as Record<string, unknown>;
    if (candidate.version !== IPC_PROTOCOL_VERSION) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Unsupported IPC protocol version',
      );
    }
    if (
      typeof candidate.connectionId !== 'string' ||
      candidate.connectionId.length === 0
    ) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC connect-to connectionId must be a non-empty string',
      );
    }
    this.assertChannelName(candidate.channel);
    if (!isRouteTargetWire(candidate.target)) {
      throw new IpcError(
        IpcErrorCode.InvalidTarget,
        'Invalid IPC route target',
        { channel: candidate.channel },
      );
    }
    if (!Array.isArray(candidate.args)) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'IPC route args must be an array',
        { channel: candidate.channel },
      );
    }
    if (
      typeof candidate.timeout !== 'number' ||
      !Number.isFinite(candidate.timeout) ||
      candidate.timeout < 0
    ) {
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'request timeout must be a finite number greater than or equal to 0',
        { channel: candidate.channel },
      );
    }
    return candidate as unknown as RoutedConnectPayload;
  }

  private runAsync(channel: string | undefined, fn: () => Promise<void>): void {
    Promise.resolve()
      .then(fn)
      .catch((error) => {
        this.reportError(error, channel ? { channel } : undefined);
      });
  }

  private disposeInternalHandlers(): void {
    for (const dispose of this.internalDisposers.splice(0)) {
      try {
        dispose();
      } catch (error) {
        this.reportError(error);
      }
    }
    for (const tracker of Array.from(this.targetRequests.values())) {
      this.detachTargetTracker(tracker);
    }
  }
}

export function createService<S extends ValidateIpcSchema<S>>(
  ...args: MainServiceArgs<S>
): MainService<S> {
  return new MainIpcServiceImpl(
    args[0] as RuntimeMainOptions | undefined,
  ) as unknown as MainService<S>;
}

export type { AuthorizeAction };
