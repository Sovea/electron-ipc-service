import {
  type CallOptions,
  type IpcError,
  IpcErrorCode,
  type IpcErrorCode as IpcErrorCodeType,
  type IpcPort,
  type IpcServiceBaseOptions,
  type MainConnectContext,
  type MainEventContext,
  type MainRequestContext,
  type PortCloseEvent,
  type PortContract,
  type RendererConnectContext,
  type RendererEventContext,
  type RendererMessagePort,
  type RendererRequestContext,
  type Unsubscribe,
  wrapPort,
} from '@sovea/electron-ipc-service';
import {
  createService as createMainService,
  type MainService,
  type MainServiceOptions,
} from '@sovea/electron-ipc-service/main';
import {
  createService as createPreloadService,
  type PreloadService,
} from '@sovea/electron-ipc-service/preload';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';
import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  MessagePortMain,
} from 'electron';

// 1. Plain type & interface schemas without `extends IpcSchema`
type SimpleSchema = {
  main: {
    requests: {
      ping: (message: string) => string;
      getVersion: () => string;
    };
    events: {
      notify: (message: string) => void;
    };
  };
  renderer: {
    requests: {
      hasUnsavedChanges: () => boolean;
    };
    events: {
      updateProgress: (percent: number) => void;
    };
  };
};

interface InterfaceOnlyMain {
  main: {
    requests: {
      interfacePing: (message: string) => Promise<string>;
    };
    events: {
      interfaceNotify: (message: string) => void;
    };
  };
}

interface InvalidMemberSchema {
  main: {
    requests: {
      invalid: string;
    };
  };
}

interface InvalidTopLevelSchema {
  main: {
    requests: { ping: () => string };
  };
  unknownSection: {
    foo: () => void;
  };
}

interface ReservedAllScopeSchema {
  renderer: {
    events: { notify: () => void };
  };
  scopes: {
    all: string;
  };
}

const baseOptions: IpcServiceBaseOptions = {
  namespace: 'app',
  onError(error) {
    error satisfies IpcError;
  },
  requestTimeout: 1_000,
};
void baseOptions;

const asyncErrorOptions: IpcServiceBaseOptions = {
  async onError(_error) {
    await Promise.resolve();
  },
};
void asyncErrorOptions;

const simpleMainOptions = {
  mainFrameOnly: true,
  namespace: 'app',
  onError(error) {
    error satisfies IpcError;
  },
  requestTimeout: 1_000,
  resolveScope: {
    all: (ctx) => {
      ctx.channel satisfies 'updateProgress';
      ctx.scope satisfies { readonly name: 'all' };
      return [];
    },
  },
} satisfies MainServiceOptions<SimpleSchema>;

const mainService = createMainService<SimpleSchema>(simpleMainOptions);
mainService satisfies MainService<SimpleSchema>;

// Zero-argument main creation when schema has no renderers/scopes
const minimalMain = createMainService<SimpleSchema>();
void minimalMain;

const removeNotify: Unsubscribe = mainService.on(
  'notify',
  (context, message) => {
    context satisfies MainEventContext;
    context.channel satisfies 'notify';
    const mainEvent: IpcMainEvent = context.event;
    void mainEvent;
    message satisfies string;
  },
);
removeNotify();

mainService.handle('ping', (context, message) => {
  context satisfies MainRequestContext;
  context.signal satisfies AbortSignal;
  context.channel satisfies 'ping';
  const invokeEvent: IpcMainInvokeEvent = context.event;
  void invokeEvent;
  return `pong:${message}`;
});

// Main -> Renderer direct webContentsId keeps exact types for common renderer channels
const unsaved: Promise<boolean> = mainService
  .to({ webContentsId: 1 })
  .invoke('hasUnsavedChanges');
void unsaved;
mainService.to({ webContentsId: 1 }).send('updateProgress', 50);
mainService.broadcast('updateProgress', 100);
mainService.scope('all').broadcast('updateProgress', 100);

// Chained .with() works before and after .to()
const callOpts: CallOptions = { timeout: 500 };
const unsavedWithTimeout: Promise<boolean> = mainService
  .with(callOpts)
  .to({ webContentsId: 1 })
  .invoke('hasUnsavedChanges');
const unsavedWithTimeout2: Promise<boolean> = mainService
  .to({ webContentsId: 1 })
  .with({ timeout: 500 })
  .invoke('hasUnsavedChanges');
void unsavedWithTimeout;
void unsavedWithTimeout2;

// @ts-expect-error events cannot be registered as request handlers
mainService.handle('notify', () => undefined);

// @ts-expect-error requests cannot be registered as events
mainService.on('ping', () => undefined);

// @ts-expect-error wrong arg type on common renderer event
mainService.to({ webContentsId: 1 }).send('updateProgress', '50%');

// Plain interface schema works cleanly
const interfaceMain = createMainService<InterfaceOnlyMain>();
interfaceMain.handle('interfacePing', (context, message) => {
  context.channel satisfies 'interfacePing';
  return Promise.resolve(message);
});
interfaceMain.on('interfaceNotify', (context, message) => {
  context.channel satisfies 'interfaceNotify';
  message satisfies string;
});

// @ts-expect-error schema members must be functions
createMainService<InvalidMemberSchema>();

// @ts-expect-error unknown top-level schema keys are rejected
createMainService<InvalidTopLevelSchema>();

// @ts-expect-error "all" scope is built-in and cannot be redeclared
createMainService<ReservedAllScopeSchema>({
  resolveScope: { all: () => [] },
});

// Preload single-renderer mode needs no role type arg
const preloadService = createPreloadService<SimpleSchema>();
preloadService satisfies PreloadService<SimpleSchema>;

preloadService.send('notify', 'hello');
const pingResult: Promise<string> = preloadService.invoke('ping', 'hello');
const verResult: Promise<string> = preloadService.invoke('getVersion');
const timedPing: Promise<string> = preloadService
  .with({ timeout: 1_000 })
  .invoke('ping', 'hello');
void pingResult;
void verResult;
void timedPing;

preloadService.handle('hasUnsavedChanges', (context) => {
  context satisfies RendererRequestContext;
  context.signal satisfies AbortSignal;
  context.channel satisfies 'hasUnsavedChanges';
  if (context.source.kind === 'renderer') {
    context.source.webContentsId satisfies number;
  } else {
    context.source satisfies { readonly kind: 'main' };
  }
  return false;
});

preloadService.on('updateProgress', (context, percent) => {
  context satisfies RendererEventContext<'updateProgress', SimpleSchema>;
  percent satisfies number;
  if (context.source.kind === 'main') {
    context.source satisfies { readonly kind: 'main' };
  } else {
    context.source.webContentsId satisfies number;
  }
  if (context.delivery.kind === 'broadcast') {
    context.delivery.scope satisfies { readonly name: 'all' };
  }
});

// @ts-expect-error schema members must be functions
createPreloadService<InvalidMemberSchema>();

// @ts-expect-error requests cannot be sent
preloadService.send('ping', 'hello');

// @ts-expect-error events cannot be invoked
preloadService.invoke('notify', 'hello');

// @ts-expect-error missing required argument
preloadService.invoke('ping');

// Testing harness types match production services
const testEnv = createTestEnv();
const testMain = testEnv.createMainService<SimpleSchema>();
const testWin = testEnv.createWindow();
const testPreload = testWin.createPreloadService<SimpleSchema>();
const testVer: Promise<string> = testPreload.invoke('getVersion');
void testMain;
void testVer;

const code = IpcErrorCode.ServiceDisposed;
code satisfies 'IPC_SERVICE_DISPOSED';
const abortedCode = IpcErrorCode.Aborted;
abortedCode satisfies 'IPC_ABORTED';
const forbiddenCode = IpcErrorCode.Forbidden;
forbiddenCode satisfies 'IPC_FORBIDDEN';
const portClosedCode = IpcErrorCode.PortClosed;
portClosedCode satisfies 'IPC_PORT_CLOSED';
const typedCode: IpcErrorCodeType = code;
void typedCode;

// Port contracts, connect/onConnect, and zero-dep wrapPort
interface LlmStreamPort {
  init: (modelId: string) => void;
  server: {
    requests: {
      generate: (prompt: string) => { totalTokens: number };
    };
    events: {
      cancel: () => void;
    };
  };
  client: {
    requests: {
      confirmTool: (name: string) => boolean;
    };
    events: {
      token: (chunk: string) => void;
      binaryChunk: (data: ArrayBuffer) => void;
    };
  };
}

interface PortSchema {
  main: {
    ports: {
      llmStream: LlmStreamPort;
      pingPort: {
        server: {
          requests: {
            ping: () => 'pong';
          };
        };
      };
    };
  };
  renderer: {
    ports: {
      telemetry: {
        init: (topic: string) => void;
        server: {
          events: {
            sample: (value: number) => void;
          };
        };
      };
    };
  };
}

const portMain = createMainService<PortSchema>({
  authorize: (ctx) => {
    ctx.signal satisfies AbortSignal;
    const _action:
      | 'request'
      | 'event'
      | 'connect'
      | 'route-request'
      | 'route-event'
      | 'route-connect'
      | 'broadcast' = ctx.action;
    void _action;
    return true;
  },
});

portMain.onConnect('llmStream', (ctx, rawPort, modelId) => {
  ctx satisfies MainConnectContext<'llmStream'>;
  ctx.signal satisfies AbortSignal;
  rawPort satisfies MessagePortMain;
  modelId satisfies string;
  const serverPort = wrapPort<LlmStreamPort, 'server'>(rawPort);
  serverPort satisfies IpcPort<LlmStreamPort, 'server'>;
  serverPort.handle('generate', (reqCtx, prompt) => {
    prompt satisfies string;
    reqCtx.channel satisfies 'generate';
    reqCtx.signal satisfies AbortSignal;
    reqCtx.transfer(new ArrayBuffer(8));
    return { totalTokens: prompt.length };
  });
  serverPort.on('cancel', () => {});
  serverPort.send('token', 'hello');
  serverPort
    .with({ transfer: [new ArrayBuffer(4)] })
    .send('binaryChunk', new ArrayBuffer(4));
  const ok: Promise<boolean> = serverPort.invoke('confirmTool', 'fs.read');
  void ok;

  // @ts-expect-error server cannot invoke server requests
  serverPort.invoke('generate', 'bad');
  // @ts-expect-error server cannot handle client requests
  serverPort.handle('confirmTool', () => true);
});

portMain.onConnectOnce('pingPort', (_ctx, rawPort) => {
  rawPort satisfies MessagePortMain;
});

const telemetryPortPromise: Promise<MessagePortMain> = portMain
  .to({ webContentsId: 1 })
  .connect('telemetry', 'cpu');
void telemetryPortPromise;

const portPreload = createPreloadService<PortSchema>();
const llmPortPromise: Promise<RendererMessagePort> = portPreload.connect(
  'llmStream',
  'qwen-7b',
);
const timedPingPort: Promise<RendererMessagePort> = portPreload
  .with({ timeout: 2_000 })
  .connect('pingPort');
void timedPingPort;

void llmPortPromise.then((rawPort) => {
  const clientPort = wrapPort<LlmStreamPort, 'client'>(rawPort);
  const res: Promise<{ totalTokens: number }> = clientPort.invoke(
    'generate',
    'hi',
  );
  clientPort.send('cancel');
  clientPort.on('token', (evtCtx, chunk) => {
    evtCtx.channel satisfies 'token';
    chunk satisfies string;
  });
  clientPort.handle('confirmTool', (_reqCtx, name) => name.length > 0);
  clientPort.onClose((event) => {
    event satisfies PortCloseEvent;
    event.remote satisfies boolean;
  });
  clientPort.start();
  clientPort.close('done');
  clientPort.dispose();
  const isClosed: boolean = clientPort.closed;
  void res;
  void isClosed;

  // @ts-expect-error client cannot invoke client requests
  clientPort.invoke('confirmTool', 'bad');
  // @ts-expect-error client cannot handle server requests
  clientPort.handle('generate', () => ({ totalTokens: 0 }));
});

portPreload.onConnect('telemetry', (ctx, rawPort, topic) => {
  ctx satisfies RendererConnectContext<'telemetry'>;
  ctx.signal satisfies AbortSignal;
  rawPort satisfies RendererMessagePort;
  topic satisfies string;
});

// @ts-expect-error missing required init argument for llmStream
portPreload.connect('llmStream');

// @ts-expect-error pingPort has no init arguments
portPreload.connect('pingPort', 'unexpected');

interface InvalidPortContractSchema {
  main: {
    ports: {
      bad: {
        extra: string;
      };
    };
  };
}

// @ts-expect-error invalid port contract key is rejected
createMainService<InvalidPortContractSchema>();

const validContract: PortContract = {
  server: { requests: { ok: () => true } },
};
void validContract;

declare const nodeWorkerPort: import('node:worker_threads').MessagePort;
const wrappedNodePort = wrapPort<LlmStreamPort, 'server'>(nodeWorkerPort);
void wrappedNodePort;

// @ts-expect-error createService is not exported from root
import { createService as createFromRoot } from '@sovea/electron-ipc-service';

void createFromRoot;

// @ts-expect-error internal modules are not public entrypoints
import type { BaseIpcService } from '@sovea/electron-ipc-service/internal/base';

declare const internalBase: BaseIpcService;
void internalBase;
