import { MessageChannel } from 'node:worker_threads';
import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  IpcRendererEvent,
} from 'electron';
import { createService as createMainServiceImpl } from './internal/main-service.js';
import { PreloadIpcServiceImpl } from './internal/preload-service.js';
import type {
  IpcMainLike,
  IpcRendererLike,
  MainService,
  MainServiceArgs,
  PreloadService,
  PreloadServiceOptions,
  RawMessagePort,
  RendererRole,
  ValidateIpcSchema,
  WebContentsLike,
  WebContentsLookup,
} from './internal/types.js';

declare const MISSING_TEST_ROLE: unique symbol;
type MissingTestRole = typeof MISSING_TEST_ROLE;

type DefaultTestRole<S> = [RendererRole<S>] extends [never]
  ? never
  : MissingTestRole;

type TestPreloadServiceArgs<S, R> = [R] extends [never]
  ? [options?: Omit<PreloadServiceOptions, 'ipcRenderer'>]
  : [R] extends [MissingTestRole]
    ? [
        options: {
          readonly __specifyRendererRole__: RendererRole<S>;
        },
      ]
    : [options?: Omit<PreloadServiceOptions, 'ipcRenderer'>];

function clonePayload<T>(value: T): T {
  return structuredClone(value);
}

class MockEmitter {
  private readonly listeners = new Map<
    string,
    Array<{ readonly fn: (...args: unknown[]) => void; readonly once: boolean }>
  >();

  on(event: string, fn: (...args: unknown[]) => void): void {
    let list = this.listeners.get(event);
    if (!list) {
      list = [];
      this.listeners.set(event, list);
    }
    list.push({ fn, once: false });
  }

  once(event: string, fn: (...args: unknown[]) => void): void {
    let list = this.listeners.get(event);
    if (!list) {
      list = [];
      this.listeners.set(event, list);
    }
    list.push({ fn, once: true });
  }

  off(event: string, fn: (...args: unknown[]) => void): void {
    const list = this.listeners.get(event);
    if (!list) return;
    const next = list.filter((entry) => entry.fn !== fn);
    if (next.length === 0) {
      this.listeners.delete(event);
    } else {
      this.listeners.set(event, next);
    }
  }

  emit(event: string, ...args: unknown[]): void {
    const list = this.listeners.get(event);
    if (!list || list.length === 0) return;
    const snapshot = [...list];
    const remaining = list.filter((entry) => !entry.once);
    if (remaining.length === 0) {
      this.listeners.delete(event);
    } else {
      this.listeners.set(event, remaining);
    }
    for (const entry of snapshot) {
      entry.fn(...args);
    }
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.length ?? 0;
  }

  clear(): void {
    this.listeners.clear();
  }
}

export interface TestWindowNavigateOptions {
  readonly isMainFrame?: boolean;
  readonly isSameDocument?: boolean;
}

export interface TestWindow {
  readonly id: number;
  readonly webContents: WebContentsLike;
  readonly ipcRenderer: IpcRendererLike;
  readonly subframeIpcRenderer: IpcRendererLike;
  createPreloadService<
    S extends ValidateIpcSchema<S>,
    R extends RendererRole<S> | MissingTestRole = DefaultTestRole<S>,
  >(
    ...args: TestPreloadServiceArgs<S, R>
  ): PreloadService<S, Extract<R, RendererRole<S>>>;
  createSubframePreloadService<
    S extends ValidateIpcSchema<S>,
    R extends RendererRole<S> | MissingTestRole = DefaultTestRole<S>,
  >(
    ...args: TestPreloadServiceArgs<S, R>
  ): PreloadService<S, Extract<R, RendererRole<S>>>;
  listenerCount(channel: string): number;
  navigate(url?: string, options?: TestWindowNavigateOptions): void;
  crash(): void;
  destroy(): void;
}

export interface TestIpcEnv {
  readonly ipcMain: IpcMainLike;
  readonly webContents: WebContentsLookup;
  createMainService<S extends ValidateIpcSchema<S>>(
    ...args: MainServiceArgs<S>
  ): MainService<S>;
  createWindow(options?: { readonly id?: number }): TestWindow;
  hasMainHandler(channel: string): boolean;
  mainListenerCount(channel: string): number;
}

export function createTestEnv(): TestIpcEnv {
  const mainHandlers = new Map<
    string,
    {
      readonly fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
      readonly once: boolean;
    }
  >();
  const mainEvents = new MockEmitter();
  const windows = new Map<number, WebContentsLike>();
  let nextWindowId = 1;

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      if (mainHandlers.has(channel)) {
        throw new Error(
          `Attempted to register a second handler for '${channel}'`,
        );
      }
      mainHandlers.set(channel, { fn: listener, once: false });
    },
    handleOnce(channel, listener) {
      if (mainHandlers.has(channel)) {
        throw new Error(
          `Attempted to register a second handler for '${channel}'`,
        );
      }
      mainHandlers.set(channel, { fn: listener, once: true });
    },
    off(channel, listener) {
      mainEvents.off(channel, listener as (...args: unknown[]) => void);
    },
    on(channel, listener) {
      mainEvents.on(channel, listener as (...args: unknown[]) => void);
    },
    once(channel, listener) {
      mainEvents.once(channel, listener as (...args: unknown[]) => void);
    },
    removeHandler(channel) {
      mainHandlers.delete(channel);
    },
  };

  const webContentsLookup: WebContentsLookup = {
    fromId(id) {
      return windows.get(id);
    },
  };

  function createWindow(options?: { readonly id?: number }): TestWindow {
    const id = options?.id ?? nextWindowId++;
    if (id >= nextWindowId) {
      nextWindowId = id + 1;
    }
    if (windows.has(id)) {
      throw new Error(`Test window with id ${id} already exists`);
    }

    let destroyed = false;
    const mainFrame = { frameId: 1, url: `app://window-${id}` };
    const subFrame = { frameId: 2, url: `https://subframe.example/${id}` };
    const wcEvents = new MockEmitter();
    const rendererEvents = new MockEmitter();

    const webContents: WebContentsLike = {
      id,
      isDestroyed: () => destroyed,
      mainFrame,
      off(event, listener) {
        wcEvents.off(event, listener);
      },
      on(event, listener) {
        wcEvents.on(event, listener);
      },
      once(event, listener) {
        wcEvents.once(event, listener);
      },
      postMessage(channel, message, transfer) {
        if (destroyed) {
          throw new Error(`Object has been destroyed (webContents ${id})`);
        }
        const clonedMessage = clonePayload(message);
        const ports = Array.isArray(transfer) ? [...transfer] : [];
        const rendererEvent = {
          ports,
          senderId: 0,
        } as unknown as IpcRendererEvent;
        queueMicrotask(() => {
          if (destroyed) return;
          rendererEvents.emit(channel, rendererEvent, clonedMessage);
        });
      },
      send(channel, ...args) {
        if (destroyed) {
          throw new Error(`Object has been destroyed (webContents ${id})`);
        }
        const clonedArgs = clonePayload(args);
        const rendererEvent = {
          ports: [],
          senderId: 0,
        } as unknown as IpcRendererEvent;
        queueMicrotask(() => {
          if (destroyed) return;
          rendererEvents.emit(channel, rendererEvent, ...clonedArgs);
        });
      },
    };

    windows.set(id, webContents);

    function createIpcRendererForFrame(frame: {
      frameId: number;
    }): IpcRendererLike {
      return {
        async invoke(channel, ...args) {
          if (destroyed) {
            throw new Error(`Object has been destroyed (webContents ${id})`);
          }
          const clonedArgs = clonePayload(args);
          const entry = mainHandlers.get(channel);
          if (!entry) {
            throw new Error(`No handler registered for '${channel}'`);
          }
          if (entry.once) {
            mainHandlers.delete(channel);
          }
          const event = {
            sender: webContents,
            senderFrame: frame,
            frameId: frame.frameId,
            processId: id,
          } as unknown as IpcMainInvokeEvent;
          const result = await entry.fn(event, ...clonedArgs);
          return clonePayload(result);
        },
        off(channel, listener) {
          rendererEvents.off(channel, listener as (...args: unknown[]) => void);
        },
        on(channel, listener) {
          rendererEvents.on(channel, listener as (...args: unknown[]) => void);
        },
        once(channel, listener) {
          rendererEvents.once(
            channel,
            listener as (...args: unknown[]) => void,
          );
        },
        send(channel, ...args) {
          if (destroyed) {
            throw new Error(`Object has been destroyed (webContents ${id})`);
          }
          const clonedArgs = clonePayload(args);
          const event = {
            sender: webContents,
            senderFrame: frame,
            frameId: frame.frameId,
            processId: id,
          } as unknown as IpcMainEvent;
          queueMicrotask(() => {
            mainEvents.emit(channel, event, ...clonedArgs);
          });
        },
      };
    }

    const ipcRenderer = createIpcRendererForFrame(mainFrame);
    const subframeIpcRenderer = createIpcRendererForFrame(subFrame);

    return {
      crash() {
        if (destroyed) return;
        wcEvents.emit('render-process-gone', {}, { reason: 'crashed' });
      },
      createPreloadService<
        S extends ValidateIpcSchema<S>,
        R extends RendererRole<S> | MissingTestRole = DefaultTestRole<S>,
      >(...args: TestPreloadServiceArgs<S, R>) {
        const opts = (args[0] ?? {}) as PreloadServiceOptions;
        return new PreloadIpcServiceImpl({
          ...opts,
          ipcRenderer,
        }) as unknown as PreloadService<S, Extract<R, RendererRole<S>>>;
      },
      createSubframePreloadService<
        S extends ValidateIpcSchema<S>,
        R extends RendererRole<S> | MissingTestRole = DefaultTestRole<S>,
      >(...args: TestPreloadServiceArgs<S, R>) {
        const opts = (args[0] ?? {}) as PreloadServiceOptions;
        return new PreloadIpcServiceImpl({
          ...opts,
          ipcRenderer: subframeIpcRenderer,
        }) as unknown as PreloadService<S, Extract<R, RendererRole<S>>>;
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        windows.delete(id);
        wcEvents.emit('destroyed');
        wcEvents.clear();
        rendererEvents.clear();
      },
      id,
      ipcRenderer,
      listenerCount(channel: string) {
        return rendererEvents.listenerCount(channel);
      },
      navigate(
        url = `app://window-${id}/reloaded`,
        navOptions: TestWindowNavigateOptions = {},
      ) {
        if (destroyed) return;
        const isMainFrame = navOptions.isMainFrame ?? true;
        const isSameDocument = navOptions.isSameDocument ?? false;
        wcEvents.emit(
          'did-start-navigation',
          { isMainFrame, isSameDocument, url },
          url,
          isSameDocument,
          isMainFrame,
        );
      },
      subframeIpcRenderer,
      webContents,
    };
  }

  return {
    createMainService<S extends ValidateIpcSchema<S>>(
      ...args: MainServiceArgs<S>
    ): MainService<S> {
      const options = (args[0] ?? {}) as Record<string, unknown>;
      return createMainServiceImpl<S>(
        ...([
          {
            createMessageChannel: () => {
              const { port1, port2 } = new MessageChannel();
              return {
                port1: port1 as unknown as RawMessagePort,
                port2: port2 as unknown as RawMessagePort,
              };
            },
            ...options,
            ipcMain,
            webContents: webContentsLookup,
          },
        ] as unknown as MainServiceArgs<S>),
      );
    },
    createWindow,
    hasMainHandler(channel: string) {
      return mainHandlers.has(channel);
    },
    ipcMain,
    mainListenerCount(channel: string) {
      return mainEvents.listenerCount(channel);
    },
    webContents: webContentsLookup,
  };
}
