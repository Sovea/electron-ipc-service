import {
  type RendererEventDelivery,
  wrapPort,
} from '@sovea/electron-ipc-service';
import { createService } from '@sovea/electron-ipc-service/preload';
import electron from 'electron';
import type {
  DriverError,
  DriverEvent,
  E2EDriver,
  E2ESchema,
  RendererId,
  TargetCallOptions,
} from './schema';
import { ipcNamespace as expectedNamespace, rendererIds } from './schema';

const { contextBridge, ipcRenderer } = electron;

const CONTROL_CHANNEL = 'e2e-control:request';
const READY_CHANNEL = 'e2e-control:renderer-ready';

function readArgument(name: string) {
  const prefix = `--${name}=`;
  return process.argv
    .find((argument) => argument.startsWith(prefix))
    ?.slice(prefix.length);
}

function assertRendererId(value: string | undefined): RendererId {
  if (rendererIds.includes(value as RendererId)) {
    return value as RendererId;
  }
  throw new Error(`Invalid renderer id: ${String(value)}`);
}

const rendererId = assertRendererId(readArgument('e2e-renderer-id'));
const namespace = readArgument('e2e-namespace');
const workspaceId = readArgument('e2e-workspace-id');
if (namespace !== expectedNamespace) {
  throw new Error(`Unexpected e2e namespace: ${String(namespace)}`);
}
if (!workspaceId) {
  throw new Error('Missing e2e workspace id');
}

const wirePrefix = `@sovea/ipc:${namespace}:`;
const events: DriverEvent[] = [];
const reportedErrors: DriverError[] = [];
let rejectReportedErrors = false;

const commonServiceOptions = {
  namespace,
  async onError(error: unknown) {
    reportedErrors.push(describeError(error));
    await Promise.resolve();
    if (rejectReportedErrors) {
      throw new Error('e2e-on-error-rejection');
    }
  },
};

function recordHandle(
  channel: string,
  data: unknown,
  source:
    | { readonly kind: 'main' }
    | { readonly kind: 'renderer'; readonly webContentsId: number },
) {
  events.push({
    kind: 'handle',
    channel,
    data,
    sourceId: source.kind === 'renderer' ? source.webContentsId : undefined,
    sourceKind: source.kind,
  });
}

function describeDelivery(delivery: RendererEventDelivery<E2ESchema>) {
  return delivery.kind === 'broadcast'
    ? {
        deliveryKind: delivery.kind,
        scope: delivery.scope,
      }
    : {};
}

let activeService: unknown;
let activeController: AbortController | undefined;

function recordAbort(channel: string, signal: AbortSignal) {
  signal.addEventListener(
    'abort',
    () => events.push({ kind: 'abort', channel }),
    { once: true },
  );
}

if (rendererId === 'main') {
  const service = createService<E2ESchema, 'main'>(commonServiceOptions);
  activeService = service;
  service.handle('duplicate', (context, value) => {
    recordHandle('duplicate', value, context.source);
    return `main:${value}`;
  });
  service.handle('mainOnly', (context) => {
    recordHandle('mainOnly', undefined, context.source);
    return 'main-only';
  });
  service.handle('common', (context, value) => {
    recordHandle('common', value, context.source);
    return `main:${value}`;
  });
  service.on('commonMessage', (context, value) => {
    events.push({
      kind: 'receive',
      channel: 'commonMessage',
      data: value,
      ...describeDelivery(context.delivery),
      sourceId:
        context.source.kind === 'renderer'
          ? context.source.webContentsId
          : undefined,
      sourceKind: context.source.kind,
    });
  });
}

if (rendererId === 'sub') {
  const service = createService<E2ESchema, 'sub'>(commonServiceOptions);
  activeService = service;
  service.handle('duplicate', (context, value) => {
    recordHandle('duplicate', value, context.source);
    return value * 2;
  });
  service.handle('subOnly', (context, enabled) => {
    recordHandle('subOnly', enabled, context.source);
    return !enabled;
  });
  service.handle('throwRenderer', (context, message) => {
    recordHandle('throwRenderer', message, context.source);
    throw new Error(message);
  });
  service.handle('unserializable', (context) => {
    recordHandle('unserializable', undefined, context.source);
    return () => 'not-cloneable';
  });
  service.handle('waitRenderer', (context) => {
    recordHandle('waitRenderer', undefined, context.source);
    recordAbort('waitRenderer', context.signal);
    return new Promise<string>(() => {});
  });
  service.handle('outOfOrder', async (context, index, delay) => {
    recordHandle('outOfOrder', { delay, index }, context.source);
    await new Promise((resolve) => setTimeout(resolve, delay));
    return { index };
  });
  service.on('receiveMessage', (context, value) => {
    events.push({
      kind: 'receive',
      channel: 'receiveMessage',
      data: value,
      sourceId:
        context.source.kind === 'renderer'
          ? context.source.webContentsId
          : undefined,
      sourceKind: context.source.kind,
    });
  });
  service.once('receiveOnceMessage', (context, value) => {
    events.push({
      kind: 'receive',
      channel: 'receiveOnceMessage',
      data: value,
      sourceId:
        context.source.kind === 'renderer'
          ? context.source.webContentsId
          : undefined,
      sourceKind: context.source.kind,
    });
  });
  service.on('throwRendererEvent', async () => {
    await Promise.resolve();
    throw new Error('renderer-event-boom');
  });
  const unsubscribeMessage = service.on(
    'unsubscribedMessage',
    (_context, value) => {
      events.push({
        kind: 'receive',
        channel: 'unsubscribedMessage',
        data: value,
      });
    },
  );
  unsubscribeMessage();
  service.handle('common', (context, value) => {
    recordHandle('common', value, context.source);
    return `sub:${value}`;
  });
  service.on('commonMessage', (context, value) => {
    events.push({
      kind: 'receive',
      channel: 'commonMessage',
      data: value,
      ...describeDelivery(context.delivery),
      sourceId:
        context.source.kind === 'renderer'
          ? context.source.webContentsId
          : undefined,
      sourceKind: context.source.kind,
    });
  });

  service.onConnect('peerStream', (context, rawPort, label) => {
    recordHandle('peerStream', label, context.source);
    const port = wrapPort<
      E2ESchema['renderers']['sub']['ports']['peerStream'],
      'server'
    >(rawPort);
    port.on('frame', (_evtCtx, buf) => {
      port.send('ack', buf.byteLength);
    });
    port.handle('waitPort', ({ signal }) => {
      recordHandle('waitPort', undefined, context.source);
      recordAbort('waitPort', signal);
      return new Promise<void>(() => {});
    });
    port.handle('doubleBytes', (reqCtx, buf) => {
      const view = new Uint8Array(buf);
      const out = new Uint8Array(view.length);
      for (let i = 0; i < view.length; i += 1) {
        out[i] = view[i] * 2;
      }
      if (context.source.kind === 'renderer') {
        reqCtx.transfer(out.buffer);
      }
      return out.buffer;
    });
  });
  service.onConnect('rejectRendererPort', (context, _port, reason) => {
    recordHandle('rejectRendererPort', reason, context.source);
    throw new Error(reason);
  });
  service.onConnect('hangPort', (context) => {
    recordHandle('hangPort', undefined, context.source);
    recordAbort('hangPort', context.signal);
    return new Promise<void>(() => {});
  });

  // Observe wire metadata separately without exposing raw ipcRenderer.
  ipcRenderer.prependListener(
    `${wirePrefix}renderer:evt:receiveMessage`,
    (
      _event,
      _data,
      metadata:
        | { source?: { kind?: 'main' | 'renderer'; webContentsId?: number } }
        | undefined,
    ) => {
      events.push({
        kind: 'wire',
        channel: 'receiveMessage',
        sourceId: metadata?.source?.webContentsId,
        sourceKind: metadata?.source?.kind,
      });
    },
  );
  ipcRenderer.prependListener(
    `${wirePrefix}renderer:req:waitRenderer`,
    (_event, _data, metadata: { requestId?: string } | undefined) => {
      events.push({
        kind: 'wire',
        channel: 'waitRenderer',
        data: { requestId: metadata?.requestId },
      });
    },
  );
}

if (rendererId === 'other') {
  const service = createService<E2ESchema, 'other'>(commonServiceOptions);
  activeService = service;
  service.handle('duplicate', (context, value) => {
    recordHandle('duplicate', value, context.source);
    return !value;
  });
  service.handle('otherOnly', (context, name) => {
    recordHandle('otherOnly', name, context.source);
    return `other:${name}`;
  });
  service.handle('common', (context, value) => {
    recordHandle('common', value, context.source);
    return `other:${value}`;
  });
  service.on('commonMessage', (context, value) => {
    events.push({
      kind: 'receive',
      channel: 'commonMessage',
      data: value,
      ...describeDelivery(context.delivery),
      sourceId:
        context.source.kind === 'renderer'
          ? context.source.webContentsId
          : undefined,
      sourceKind: context.source.kind,
    });
  });
}

type DynamicTargetHandle = {
  connect(channel: string, ...args: unknown[]): Promise<MessagePort>;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  with(options: {
    timeout?: number;
    signal?: AbortSignal;
  }): DynamicTargetHandle;
};

type DynamicPreloadService = {
  connect(channel: string, ...args: unknown[]): Promise<MessagePort>;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  to(...args: unknown[]): DynamicTargetHandle;
  with(options: { timeout?: number; signal?: AbortSignal }): {
    connect(channel: string, ...args: unknown[]): Promise<MessagePort>;
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    to(...args: unknown[]): DynamicTargetHandle;
  };
  broadcast(channel: string, ...args: unknown[]): void;
  scope(...args: unknown[]): {
    broadcast(channel: string, ...args: unknown[]): void;
  };
  handle(
    channel: string,
    listener: (...args: unknown[]) => unknown,
  ): () => void;
  dispose(): void;
};

function selectTarget(
  service: DynamicPreloadService,
  target: TargetCallOptions['target'],
): DynamicTargetHandle {
  if ('webContentsId' in target) {
    return service.to({ webContentsId: target.webContentsId });
  }
  return target.key !== undefined
    ? service.to(target.role, target.key)
    : service.to(target.role);
}

function describeError(error: unknown): DriverError {
  if (!(error instanceof Error)) {
    return {
      message: String(error),
      name: 'Error',
    };
  }
  const details = error as Error & {
    code?: string;
    remoteCode?: string;
  };
  return {
    code: details.code,
    message: details.message,
    name: details.name,
    remoteCode: details.remoteCode,
  };
}

async function captureError(operation: () => Promise<unknown>) {
  try {
    await operation();
  } catch (error) {
    return describeError(error);
  }
  throw new Error('Expected IPC operation to fail');
}

const runtimeService = activeService as DynamicPreloadService;
const driver: E2EDriver = {
  ready: true,
  rendererId,
  invokeMain(channel, data = [], timeout) {
    return timeout !== undefined
      ? runtimeService.with({ timeout }).invoke(channel, ...data)
      : runtimeService.invoke(channel, ...data);
  },
  invokeMainError(channel, data = [], timeout) {
    return captureError(() =>
      timeout !== undefined
        ? runtimeService.with({ timeout }).invoke(channel, ...data)
        : runtimeService.invoke(channel, ...data),
    );
  },
  sendMain(channel, data = []) {
    runtimeService.send(channel, ...data);
  },
  invokeTo(channel, options) {
    const handle = selectTarget(runtimeService, options.target);
    const targetHandle =
      options.timeout !== undefined
        ? handle.with({ timeout: options.timeout })
        : handle;
    return targetHandle.invoke(channel, ...(options.data ?? []));
  },
  invokeToError(channel, options) {
    return captureError(() => {
      const handle = selectTarget(runtimeService, options.target);
      const targetHandle =
        options.timeout !== undefined
          ? handle.with({ timeout: options.timeout })
          : handle;
      return targetHandle.invoke(channel, ...(options.data ?? []));
    });
  },
  forgeReply(requestId, value) {
    ipcRenderer.send(`${wirePrefix}sys:reply-to`, {
      requestId,
      response: {
        ok: true,
        value,
      },
      version: 2,
    });
  },
  sendTo(channel, options) {
    selectTarget(runtimeService, options.target).send(
      channel,
      ...(options.data ?? []),
    );
  },
  broadcast(channel, options) {
    const data = options.data ?? [];
    if (!options.scope || options.scope.name === 'all') {
      runtimeService.broadcast(channel, ...data);
    } else {
      runtimeService
        .scope(options.scope.name, options.scope.value)
        .broadcast(channel, ...data);
    }
  },
  getEvents() {
    return [...events];
  },
  clearEvents() {
    events.length = 0;
  },
  control<T>(command: string, payload?: unknown) {
    return ipcRenderer.invoke(CONTROL_CHANNEL, command, payload) as Promise<T>;
  },
  async localControl<T>(command: string, payload?: unknown) {
    switch (command) {
      case 'reported-errors':
        return [...reportedErrors] as T;
      case 'clear-reported-errors':
        reportedErrors.length = 0;
        return true as T;
      case 'reject-reported-errors':
        rejectReportedErrors = payload === true;
        return rejectReportedErrors as T;
      case 'register-duplicate-handler': {
        const competingService = createService<E2ESchema, 'sub'>({ namespace });
        try {
          const dispose = competingService.handle('duplicate', () => 0);
          dispose();
          competingService.dispose();
        } catch (error) {
          competingService.dispose();
          return describeError(error) as T;
        }
        throw new Error('Expected duplicate renderer handler registration');
      }
      case 'abort-in-flight':
        activeController?.abort();
        return true as T;
      case 'start-cancellable': {
        const controller = new AbortController();
        activeController = controller;
        const options = { signal: controller.signal, timeout: 0 };
        const peer = runtimeService.to('sub', workspaceId);
        try {
          if (payload === 'waitPort') {
            const port = wrapPort<
              E2ESchema['renderers']['sub']['ports']['peerStream'],
              'client'
            >(await peer.connect('peerStream', 'abort-rpc'));
            try {
              // Leave the port open so a close cannot mask a lost cancel frame.
              const result = await captureError(() =>
                port.with(options).invoke('waitPort'),
              );
              await port.invoke('doubleBytes', new ArrayBuffer(1));
              return result as T;
            } finally {
              port.close();
            }
          }
          return (await captureError(() =>
            payload === 'hangPort'
              ? peer.with(options).connect('hangPort')
              : peer.with(options).invoke('waitRenderer'),
          )) as T;
        } finally {
          activeController = undefined;
        }
      }
      case 'dispose-with-pending': {
        const eventChannel = `${wirePrefix}renderer:evt:commonMessage`;
        const requestChannel = `${wirePrefix}renderer:req:duplicate`;
        const eventListenerCountBefore =
          ipcRenderer.listenerCount(eventChannel);
        const listenerCountBefore = ipcRenderer.listenerCount(requestChannel);
        const pending = captureError(() =>
          runtimeService
            .to('sub', workspaceId)
            .with({ timeout: 1_000 })
            .invoke('waitRenderer'),
        );
        await Promise.resolve();
        runtimeService.dispose();
        const error = await pending;
        return {
          error,
          eventListenerCountAfter: ipcRenderer.listenerCount(eventChannel),
          eventListenerCountBefore,
          listenerCountAfter: ipcRenderer.listenerCount(requestChannel),
          listenerCountBefore,
        } as T;
      }
      case 'port-main-roundtrip': {
        const session = typeof payload === 'string' ? payload : 'sess-1';
        const rawPort = await runtimeService.connect('mainStream', session);
        const port = wrapPort<
          E2ESchema['main']['ports']['mainStream'],
          'client'
        >(rawPort);
        const tokens: string[] = [];
        try {
          const pongReceived = new Promise<void>((resolve) => {
            port.on('token', (_evtCtx, chunk) => {
              tokens.push(chunk);
              if (chunk === 'pong:7') {
                resolve();
              }
            });
          });
          port.handle('checkClient', (_reqCtx, tag) => `client:${tag}`);

          const echo = await port.invoke('echo', 'hi');
          const buf = new Uint8Array([10, 20, 30, 40]).buffer;
          const sum = await port.invoke('sumBuffer', buf);
          port.send('ping', 7);
          await pongReceived;

          return {
            echo,
            sum,
            tokens,
          } as T;
        } finally {
          port.close('e2e-done');
        }
      }
      case 'port-main-reject': {
        const reason = typeof payload === 'string' ? payload : 'denied-main';
        return (await captureError(() =>
          runtimeService.connect('rejectMainPort', reason),
        )) as T;
      }
      case 'port-peer-roundtrip': {
        const label = typeof payload === 'string' ? payload : 'peer-1';
        const rawPort = await runtimeService
          .to('sub', workspaceId)
          .connect('peerStream', label);
        const port = wrapPort<
          E2ESchema['renderers']['sub']['ports']['peerStream'],
          'client'
        >(rawPort);
        try {
          const ackPromise = new Promise<number>((resolve) => {
            port.once('ack', (_evtCtx, len) => resolve(len));
          });
          const frameBuf = new Uint8Array([1, 2, 3, 4, 5]).buffer;
          port.with({ transfer: [frameBuf] }).send('frame', frameBuf);
          const frameNeutered = frameBuf.byteLength === 0;
          const ackLen = await ackPromise;

          const inputBuf = new Uint8Array([5, 10, 15]).buffer;
          const outputBuf = await port
            .with({ transfer: [inputBuf] })
            .invoke('doubleBytes', inputBuf);
          const inputNeutered = inputBuf.byteLength === 0;
          return {
            ackLen,
            doubled: Array.from(new Uint8Array(outputBuf)),
            frameNeutered,
            inputNeutered,
          } as T;
        } finally {
          port.close('peer-done');
        }
      }
      case 'port-peer-reject': {
        const reason = typeof payload === 'string' ? payload : 'denied-peer';
        return (await captureError(() =>
          runtimeService
            .to('sub', workspaceId)
            .connect('rejectRendererPort', reason),
        )) as T;
      }
      default:
        throw new Error(`Unknown local control command: ${command}`);
    }
  },
};

contextBridge.exposeInMainWorld('e2e', driver);
ipcRenderer.send(READY_CHANNEL, rendererId);
