import path from 'node:path';
import { wrapPort } from '@sovea/electron-ipc-service';
import {
  createService,
  type MainService,
} from '@sovea/electron-ipc-service/main';
import electron, {
  type BrowserWindow as ElectronBrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import type {
  BroadcastCallOptions,
  DriverError,
  E2ESchema,
  RendererId,
  TargetCallOptions,
} from './schema';
import { rendererIds } from './schema';

const { app, BrowserWindow, ipcMain } = electron;

const CONTROL_CHANNEL = 'e2e-control:request';
const READY_CHANNEL = 'e2e-control:renderer-ready';
const namespace = process.env.E2E_NAMESPACE;
const workspaceId = process.env.E2E_WORKSPACE_ID || 'default-workspace';
const windows = new Map<RendererId, ElectronBrowserWindow>();
const readyRenderers = new Set<RendererId>();
const mainEvents: Array<{ channel: string; value: string }> = [];

let service: MainService<E2ESchema> | undefined;
let mainEventDisposer: (() => void) | undefined;
let removableDisposer: (() => void) | undefined;
let removableGeneration = 1;
let cleanedUp = false;

if (!namespace) {
  throw new Error('Missing E2E namespace');
}

if (process.env.E2E_USER_DATA_DIR) {
  app.setPath('userData', process.env.E2E_USER_DATA_DIR);
}

function getWindowId(role: RendererId, queryWorkspaceId: string) {
  if (queryWorkspaceId !== workspaceId) {
    return undefined;
  }
  return windows.get(role)?.webContents.id;
}

function getAllWindowIds() {
  return [...windows.values()].map((window) => window.webContents.id);
}

function installRemovableHandler() {
  removableDisposer = service?.handle('removableMain', (_context, value) => {
    return `handler-${removableGeneration}:${value}`;
  });
}

function installService() {
  service = createService<E2ESchema>({
    namespace,
    requestTimeout: 300,
    resolveScope: {
      all: () => {
        const ids = getAllWindowIds();
        return [...ids, ...ids];
      },
      renderer: (targetRole) => {
        const targetId = windows.get(targetRole)?.webContents.id;
        return targetId === undefined ? [] : [targetId];
      },
      withMissingTarget: (wsId) =>
        wsId === workspaceId ? [999_999, -1, ...getAllWindowIds()] : [],
      workspace: (wsId) => (wsId === workspaceId ? getAllWindowIds() : []),
    },
    resolveTarget: {
      main: (wsId) => getWindowId('main', wsId),
      other: (wsId) => getWindowId('other', wsId),
      sub: (wsId) => getWindowId('sub', wsId),
    },
  });

  mainEventDisposer = service.on('mainEvent', (_context, value) => {
    mainEvents.push({ channel: 'mainEvent', value });
  });
  service.once('mainOnceEvent', (_context, value) => {
    mainEvents.push({ channel: 'mainOnceEvent', value });
  });
  service.handle('echoMain', (_context, value) => value);
  service.handle('asyncMain', async (_context, value) => value * 2);
  service.handle('throwMain', (_context, message) => {
    throw new Error(message);
  });
  service.handle('waitMain', () => new Promise<string>(() => {}));
  service.handleOnce('onceMain', (_context, value) => `once:${value}`);
  service.handle('sameChannel', (_context, value) => `request:${value}`);
  service.on('sameChannel', (_context, value) => {
    mainEvents.push({ channel: 'sameChannel', value });
  });
  service.on('throwMainEvent', async () => {
    await Promise.resolve();
    throw new Error('main-event-boom');
  });
  service.onConnect('mainStream', (_context, rawPort, session) => {
    const port = wrapPort<E2ESchema['main']['ports']['mainStream'], 'server'>(
      rawPort,
    );
    port.send('token', `init:${session}`);
    port.handle('echo', async (_reqCtx, value) => {
      const tag = await port.invoke('checkClient', value);
      return `${session}:${tag}`;
    });
    port.handle('sumBuffer', (_reqCtx, buf) => {
      const view = new Uint8Array(buf);
      let total = 0;
      for (const byte of view) {
        total += byte;
      }
      return total;
    });
    port.on('ping', (_evtCtx, n) => {
      port.send('token', `pong:${n}`);
    });
  });
  service.onConnect('rejectMainPort', (_context, _port, reason) => {
    throw new Error(reason);
  });
  installRemovableHandler();
}

function disposeService() {
  const currentService = service;
  currentService?.dispose();
  currentService?.dispose();
  service = undefined;
  mainEventDisposer = undefined;
  removableDisposer = undefined;
}

function createWindow(rendererId: RendererId) {
  const window = new BrowserWindow({
    width: 640,
    height: 480,
    show: false,
    title: `e2e-${rendererId}`,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(
        app.getAppPath(),
        'dist-electron',
        'preload',
        'index.mjs',
      ),
      additionalArguments: [
        `--e2e-namespace=${namespace}`,
        `--e2e-renderer-id=${rendererId}`,
        `--e2e-workspace-id=${workspaceId}`,
      ],
    },
  });
  windows.set(rendererId, window);
  window.on('closed', () => {
    windows.delete(rendererId);
  });
  void window.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'), {
    query: { renderer: rendererId },
  });
}

function assertRendererId(value: unknown): RendererId {
  if (rendererIds.includes(value as RendererId)) {
    return value as RendererId;
  }
  throw new Error(`Unknown renderer id: ${String(value)}`);
}

type MainInvokePayload = {
  channel: string;
  options: TargetCallOptions;
};

type MainSendPayload = {
  channel: string;
  options: Omit<TargetCallOptions, 'timeout'>;
};

type MainBroadcastPayload = {
  channel: string;
  options: BroadcastCallOptions;
};

type DynamicTargetHandle = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  with(options: { timeout?: number }): DynamicTargetHandle;
};

type DynamicMainService = {
  to(...args: unknown[]): DynamicTargetHandle;
  broadcast(channel: string, ...args: unknown[]): void;
  scope(...args: unknown[]): {
    broadcast(channel: string, ...args: unknown[]): void;
  };
};

function selectTarget(
  currentService: DynamicMainService,
  target: TargetCallOptions['target'],
): DynamicTargetHandle {
  if ('webContentsId' in target) {
    return currentService.to({ webContentsId: target.webContentsId });
  }
  return target.key !== undefined
    ? currentService.to(target.role, target.key)
    : currentService.to(target.role);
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

async function handleControl(
  event: IpcMainInvokeEvent,
  command: string,
  payload: unknown,
) {
  switch (command) {
    case 'state':
      return {
        electronVersion: process.versions.electron,
        workspaceId,
        readyRenderers: [...readyRenderers].sort(),
        windowIds: Object.fromEntries(
          [...windows].map(([id, window]) => [id, window.webContents.id]),
        ),
      };
    case 'main-events':
      return [...mainEvents];
    case 'clear-main-events':
      mainEvents.length = 0;
      return true;
    case 'flush':
      return true;
    case 'unsubscribe-main-event':
      mainEventDisposer?.();
      mainEventDisposer = undefined;
      return true;
    case 'replace-removable-handler':
      {
        const staleDisposer = removableDisposer;
        staleDisposer?.();
        removableGeneration += 1;
        installRemovableHandler();
        staleDisposer?.();
      }
      return removableGeneration;
    case 'dispose-service':
      disposeService();
      return true;
    case 'recreate-service':
      if (!service) {
        installService();
      }
      return true;
    case 'window-id':
      return windows.get(assertRendererId(payload))?.webContents.id;
    case 'invoke-renderer': {
      const { channel, options } = payload as MainInvokePayload;
      const current = service as unknown as DynamicMainService | undefined;
      if (!current) {
        throw new Error('Main IPC service is not available');
      }
      const handle = selectTarget(current, options.target);
      const targetHandle =
        options.timeout !== undefined
          ? handle.with({ timeout: options.timeout })
          : handle;
      return targetHandle.invoke(channel, ...(options.data ?? []));
    }
    case 'invoke-renderer-error': {
      const { channel, options } = payload as MainInvokePayload;
      return captureError(() => {
        const current = service as unknown as DynamicMainService | undefined;
        if (!current) {
          throw new Error('Main IPC service is not available');
        }
        const handle = selectTarget(current, options.target);
        const targetHandle =
          options.timeout !== undefined
            ? handle.with({ timeout: options.timeout })
            : handle;
        return targetHandle.invoke(channel, ...(options.data ?? []));
      });
    }
    case 'send-renderer': {
      const { channel, options } = payload as MainSendPayload;
      const current = service as unknown as DynamicMainService | undefined;
      if (!current) {
        throw new Error('Main IPC service is not available');
      }
      selectTarget(current, options.target).send(
        channel,
        ...(options.data ?? []),
      );
      return true;
    }
    case 'broadcast-from-main': {
      const { channel, options } = payload as MainBroadcastPayload;
      const current = service as unknown as DynamicMainService | undefined;
      if (!current) {
        throw new Error('Main IPC service is not available');
      }
      const data = options.data ?? [];
      if (!options.scope || options.scope.name === 'all') {
        current.broadcast(channel, ...data);
      } else {
        current
          .scope(options.scope.name, options.scope.value)
          .broadcast(channel, ...data);
      }
      return true;
    }
    case 'connect-renderer-peer-stream': {
      if (!service) {
        throw new Error('Main IPC service is not available');
      }
      const label = typeof payload === 'string' ? payload : 'main-label';
      const rawPort = await service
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
        const frameBuf = new Uint8Array([3, 6, 9]).buffer;
        port.send('frame', frameBuf);
        const ackLen = await ackPromise;

        const inputBuf = new Uint8Array([4, 8, 12]).buffer;
        const outputBuf = await port.invoke('doubleBytes', inputBuf);
        return {
          ackLen,
          doubled: Array.from(new Uint8Array(outputBuf)),
        };
      } finally {
        port.close('main-done');
      }
    }
    case 'connect-renderer-hang-error': {
      const timeout =
        typeof payload === 'number' && Number.isFinite(payload)
          ? payload
          : 5_000;
      return captureError(() => {
        if (!service) {
          throw new Error('Main IPC service is not available');
        }
        return service
          .to('sub', workspaceId)
          .with({ timeout })
          .connect('hangPort');
      });
    }
    case 'reload-window': {
      const target = windows.get(assertRendererId(payload));
      target?.webContents.reload();
      return true;
    }
    case 'close-self':
      BrowserWindow.fromWebContents(event.sender)?.close();
      return true;
    default:
      throw new Error(`Unknown control command: ${command}`);
  }
}

const onRendererReady = (_event: IpcMainEvent, rendererId: RendererId) => {
  readyRenderers.add(assertRendererId(rendererId));
};

ipcMain.handle(CONTROL_CHANNEL, handleControl);
ipcMain.on(READY_CHANNEL, onRendererReady);

app.on('before-quit', () => {
  if (cleanedUp) {
    return;
  }
  cleanedUp = true;
  disposeService();
  ipcMain.removeHandler(CONTROL_CHANNEL);
  ipcMain.off(READY_CHANNEL, onRendererReady);
});

app.on('window-all-closed', () => {
  app.quit();
});

await app.whenReady();
installService();
for (const rendererId of rendererIds) {
  createWindow(rendererId);
}
