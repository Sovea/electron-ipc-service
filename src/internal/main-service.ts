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
import type { Operation } from './lifecycle/operations.js';
import { Peers } from './lifecycle/peers.js';
import { Registration } from './lifecycle/registrations.js';
import { safeClosePort } from './port.js';
import {
  callTimeout,
  errorResponse,
  type IncomingPortConnectPayload,
  IPC_PROTOCOL_VERSION,
  type IpcResponse,
  isCallId,
  isMainConnectPayload,
  isReplyMessage,
  isRouteTargetWire,
  isScopeWire,
  mainCancelChannel,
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
  rendererCancelChannel,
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

function callerKey(event: IpcMainInvokeEvent | IpcMainEvent, id: string) {
  return JSON.stringify([event.sender.id, event.processId, event.frameId, id]);
}

type ConnectListener = (
  context: MainConnectContext,
  port: MessagePortMain,
  ...args: unknown[]
) => unknown;
type RequestListener = (
  context: MainRequestContext,
  ...args: unknown[]
) => unknown;
type EventHandler = (context: MainEventContext, ...args: unknown[]) => unknown;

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
  private readonly peers = new Peers();
  private incomingCalls = 0;
  private readonly cancelIncoming = (event: IpcMainEvent, payload: unknown) => {
    if (isCallId(payload) && (!this.mainFrameOnly || isMainFrameEvent(event)))
      this.incoming.cancel(callerKey(event, payload.requestId));
  };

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

  handle(channel: string, listener: RequestListener) {
    return this.registerCall(channel, listener, false);
  }
  handleOnce(channel: string, listener: RequestListener) {
    return this.registerCall(channel, listener, true);
  }
  on(channel: string, listener: EventHandler) {
    return this.registerEvent(channel, listener, false);
  }
  once(channel: string, listener: EventHandler) {
    return this.registerEvent(channel, listener, true);
  }
  onConnect(channel: string, listener: ConnectListener) {
    return this.registerConnect(channel, listener, false);
  }
  onConnectOnce(channel: string, listener: ConnectListener) {
    return this.registerConnect(channel, listener, true);
  }

  private registerCall(
    channel: string,
    listener: RequestListener,
    once: boolean,
  ) {
    this.assertActive();
    const ipcChannel = mainRequestChannel(this.prefix, channel);
    const registration = new Registration(once);
    const wrapped = async (event: IpcMainInvokeEvent, payload: unknown) => {
      try {
        this.assertMainFrame(event, channel);
        if (
          !isCallId(payload) ||
          !('args' in payload) ||
          !Array.isArray(payload.args)
        ) {
          throw new IpcError(IpcErrorCode.ProtocolError, 'Invalid IPC call', {
            channel,
          });
        }
        const args = payload.args;
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        return await this.accept(
          { action: 'request', channel, event, source },
          payload.requestId,
          async (op) => {
            registration.claim(off);
            const result = await op.wait(
              listener(
                { channel, event, source, kind: 'request', signal: op.signal },
                ...args,
              ),
            );
            return successResponse(result);
          },
          registration,
          callTimeout(payload),
        );
      } catch (error) {
        return errorResponse(serializeIpcError(error));
      }
    };
    const off: Unsubscribe = this.registerRequestHandler(
      channel,
      ipcChannel,
      () => this.ipcMain.handle(ipcChannel, wrapped),
      registration,
    );
    return off;
  }

  private registerEvent(
    channel: string,
    listener: EventHandler,
    once: boolean,
  ) {
    this.assertActive();
    const ipcChannel = mainEventChannel(this.prefix, channel);
    const registration = new Registration(once);
    const wrapped = (event: IpcMainEvent, ...args: unknown[]) => {
      const source = {
        kind: 'renderer' as const,
        webContentsId: event.sender.id,
      };
      this.runAsync(channel, () =>
        this.accept(
          { action: 'event', channel, event, source },
          undefined,
          async (op) => {
            registration.claim(off);
            await op.wait(
              listener({ channel, event, kind: 'event', source }, ...args),
            );
          },
          registration,
        ),
      );
    };
    this.ipcMain.on(ipcChannel, wrapped);
    const off: Unsubscribe = this.ownRegistration(() => {
      registration.close();
      this.ipcMain.off(ipcChannel, wrapped);
    });
    return off;
  }
  private registerConnect(
    channel: string,
    listener: ConnectListener,
    once: boolean,
  ) {
    this.assertActive();
    const ipcChannel = mainPortChannel(this.prefix, channel);
    const registration = new Registration(once);
    const wrapped = async (event: IpcMainInvokeEvent, payload: unknown) => {
      try {
        this.assertMainFrame(event, channel);
        if (!isMainConnectPayload(payload))
          throw new IpcError(
            IpcErrorCode.ProtocolError,
            'Invalid IPC connection',
            { channel },
          );
        const source = {
          kind: 'renderer' as const,
          webContentsId: event.sender.id,
        };
        return await this.accept(
          { action: 'connect', channel, event, source },
          payload.connectionId,
          async (op) => {
            registration.claim(off);
            const { port1, port2 } = this.createMessageChannel(channel);
            try {
              await op.wait(
                listener(
                  {
                    channel,
                    event,
                    source,
                    kind: 'connect',
                    signal: op.signal,
                  },
                  port2 as unknown as MessagePortMain,
                  ...payload.args,
                ),
              );
              return this.deliverPort(
                event,
                channel,
                payload.connectionId,
                port1,
                op,
              );
            } catch (error) {
              safeClosePort(port1);
              safeClosePort(port2);
              throw error;
            }
          },
          registration,
          callTimeout(payload),
        );
      } catch (error) {
        return errorResponse(serializeIpcError(error));
      }
    };
    const off: Unsubscribe = this.registerRequestHandler(
      channel,
      ipcChannel,
      () => this.ipcMain.handle(ipcChannel, wrapped),
      registration,
    );
    return off;
  }

  private deliverPort(
    event: IpcMainInvokeEvent,
    channel: string,
    connectionId: string,
    port: RawMessagePort,
    op: Operation,
  ) {
    this.checkCaller(event, channel, op);
    const payload: PortAcceptPayload = {
      connectionId,
      version: IPC_PROTOCOL_VERSION,
    };
    this.postPortToTarget(
      event.sender as unknown as WebContentsLike,
      systemChannel(this.prefix, 'port-accept'),
      payload,
      port,
      {
        channel,
        requestId: connectionId,
        targetWebContentsId: event.sender.id,
      },
    );
    return successResponse(true);
  }

  private checkCaller(
    event: IpcMainInvokeEvent | IpcMainEvent,
    channel: string,
    op: Operation,
  ) {
    this.assertActive();
    op.signal.throwIfAborted();
    if (event.sender.isDestroyed())
      throw new IpcError(
        IpcErrorCode.TargetNotFound,
        'IPC source is unavailable',
        { channel },
      );
    this.assertMainFrame(event, channel);
  }

  private async accept<T>(
    context: Omit<AuthorizeContext, 'signal'>,
    id: string | undefined,
    execute: (op: Operation) => Promise<T>,
    registration?: Registration,
    timeout = 0,
  ): Promise<T> {
    this.assertActive();
    const { channel, event } = context;
    this.assertMainFrame(event, channel);
    const key = callerKey(event, id ?? this.generateId());
    return this.incoming.run(key, timeout, async (op) => {
      const untrack = this.peers.track(
        event.sender as unknown as WebContentsLike,
        () =>
          op.cancel(
            new IpcError(
              IpcErrorCode.TargetNotFound,
              'IPC source disconnected',
              { channel },
            ),
          ),
      );
      if (id) this.incomingCalls += 1;
      if (id && this.incomingCalls === 1)
        this.ipcMain.on(mainCancelChannel(this.prefix), this.cancelIncoming);
      try {
        const unwatch = registration?.watch(op);
        try {
          await op.wait(
            this.assertAuthorized({ ...context, signal: op.signal }),
          );
          this.checkCaller(event, channel, op);
        } finally {
          unwatch?.();
        }
        return await execute(op);
      } finally {
        untrack();
        if (id) this.incomingCalls -= 1;
        if (id && this.incomingCalls === 0)
          this.ipcMain.off(mainCancelChannel(this.prefix), this.cancelIncoming);
      }
    });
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
        return await this.accept(
          {
            action: 'route-request',
            channel: parsed.channel,
            event,
            source,
            target: toAuthorizeTarget(parsed.target),
          },
          parsed.requestId,
          (op) =>
            this.dispatchRequest(
              source,
              parsed.channel,
              parsed.target,
              parsed.args,
              { timeout: parsed.timeout, signal: op.signal },
            ),
          undefined,
          parsed.timeout,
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
        await this.accept(
          {
            action: 'route-event',
            channel: parsed.channel,
            event,
            source,
            target: toAuthorizeTarget(parsed.target),
          },
          undefined,
          async () => {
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
          },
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
        await this.accept(
          {
            action: 'broadcast',
            channel: parsed.channel,
            event,
            scope: toPublicScope(parsed.scope),
            source,
          },
          undefined,
          async () => {
            this.dispatchBroadcast(
              source,
              parsed.channel,
              parsed.scope,
              parsed.args,
              event,
            );
          },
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
        return await this.accept(
          {
            action: 'route-connect',
            channel: parsed.channel,
            event,
            source,
            target: toAuthorizeTarget(parsed.target),
          },
          parsed.connectionId,
          async (op) => {
            port1 = await this.dispatchConnect(
              source,
              parsed.channel,
              parsed.target,
              parsed.args,
              { timeout: parsed.timeout, signal: op.signal },
            );
            return this.deliverPort(
              event,
              parsed.channel,
              parsed.connectionId,
              port1,
              op,
            );
          },
          undefined,
          parsed.timeout,
        );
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

  private async dispatchConnect(
    source: IpcSource,
    channel: string,
    targetWire: RouteTargetWire,
    args: readonly unknown[],
    options?: CallOptions,
  ): Promise<RawMessagePort> {
    this.assertActive();
    if (options?.signal?.aborted) throw this.abortError(channel);
    const { port1, port2 } = this.createMessageChannel(channel);
    let transferred = false;
    try {
      const response = await this.dispatch(
        channel,
        targetWire,
        options,
        (target, connectionId, timeout) => {
          const payload: IncomingPortConnectPayload = {
            args,
            connectionId,
            source,
            timeout,
            version: IPC_PROTOCOL_VERSION,
          };
          this.postPortToTarget(
            target,
            rendererPortChannel(this.prefix, channel),
            payload,
            port2,
            {
              channel,
              requestId: connectionId,
              targetWebContentsId: target.id,
            },
          );
          transferred = true;
        },
      );
      unwrapResponse(response, { channel });
      return port1;
    } catch (error) {
      safeClosePort(port1);
      if (!transferred) safeClosePort(port2);
      throw error;
    }
  }

  private dispatchRequest(
    source: IpcSource,
    channel: string,
    targetWire: RouteTargetWire,
    args: readonly unknown[],
    options?: CallOptions,
  ) {
    return this.dispatch(
      channel,
      targetWire,
      options,
      (target, requestId, timeout) => {
        const metadata: RoutedRequestMetadata = {
          kind: 'request',
          requestId,
          source,
          timeout,
          version: IPC_PROTOCOL_VERSION,
        };
        this.sendToTarget(
          target,
          rendererRequestChannel(this.prefix, channel),
          [args, metadata],
          { channel, requestId, targetWebContentsId: target.id },
        );
      },
    );
  }

  private async dispatch(
    channel: string,
    targetWire: RouteTargetWire,
    options: CallOptions | undefined,
    send: (target: WebContentsLike, id: string, timeout: number) => void,
  ): Promise<IpcResponse> {
    this.assertActive();
    const signal = options?.signal;
    if (signal?.aborted)
      throw this.abortError(channel, undefined, undefined, signal.reason);
    this.ensureReplyHandler();
    const target = this.resolveTargetWebContents(targetWire, channel);
    const targetWebContentsId = target.id;
    const requestId = this.generateId();
    const timeout = this.resolveTimeout(options?.timeout);
    this.assertActive();
    return new Promise<IpcResponse>((resolve, reject) => {
      let sent = false;
      const fail = (reason = 'was destroyed') =>
        this.rejectPendingRequest(
          requestId,
          new IpcError(
            IpcErrorCode.TargetNotFound,
            `webContents with id ${targetWebContentsId} ${reason}`,
            {
              channel,
              requestId,
              targetWebContentsId,
            },
          ),
        );
      const onAbort = () =>
        this.rejectPendingRequest(
          requestId,
          signal?.reason instanceof IpcError && this.isDisposed
            ? signal.reason
            : this.abortError(
                channel,
                requestId,
                targetWebContentsId,
                signal?.reason,
              ),
        );
      const untrack = this.peers.track(target, fail);
      const timer = this.createTimeout(timeout, () =>
        this.rejectPendingRequest(
          requestId,
          this.timeoutError(channel, requestId, targetWebContentsId),
        ),
      );
      this.addPendingRequest(requestId, {
        channel,
        targetWebContentsId,
        timeout: timer,
        cleanup: () => {
          untrack();
          signal?.removeEventListener('abort', onAbort);
        },
        resolve: (data) => resolve(data as IpcResponse),
        reject: (error) => {
          reject(error);
          if (sent) {
            try {
              if (!target.isDestroyed())
                target.send(rendererCancelChannel(this.prefix), {
                  version: IPC_PROTOCOL_VERSION,
                  requestId,
                });
            } catch {
              /* A disconnected target has already dropped its work. */
            }
          }
        },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (target.isDestroyed()) {
          fail();
          return;
        }
        sent = true;
        send(target, requestId, timeout);
      } catch (error) {
        this.rejectPendingRequest(
          requestId,
          toIpcError(error, IpcErrorCode.TargetNotFound, {
            channel,
            requestId,
            targetWebContentsId,
          }),
        );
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
    registration: Registration,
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
      registration.close();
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
    if (!isCallId(candidate))
      throw new IpcError(
        IpcErrorCode.ProtocolError,
        'Invalid routed request ID',
      );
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
    fn().catch((error) => {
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
    this.ipcMain.off(mainCancelChannel(this.prefix), this.cancelIncoming);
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
