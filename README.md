# Electron IPC Service

Type-safe request-response, event, routing, scoped broadcast, and
`MessageChannelMain` (`MessagePort` + `Transferable`) IPC for Electron main,
preload, renderer, and `UtilityProcess` — with zero runtime dependencies, dual
ESM + CommonJS output, and an in-memory testing harness.

## Install

```sh
npm install @sovea/electron-ipc-service
```

Electron 28.0.0 or newer is required. Both ESM (`import`) and CommonJS
(`require`) are supported out of the box, including sandboxed CJS preload
scripts.

## Entry points

| Subpath | Purpose | Electron runtime import |
| --- | --- | --- |
| `@sovea/electron-ipc-service` | Shared types, `wrapPort`, error classes (`IpcError`, `IpcTimeoutError`, `IpcRemoteError`), and `IpcErrorCode` | None (Main / Preload / Renderer / Worker / `UtilityProcess` safe) |
| `@sovea/electron-ipc-service/main` | `createService` for Electron Main | `ipcMain`, `webContents`, `MessageChannelMain` (lazy / injectable) |
| `@sovea/electron-ipc-service/preload` | `createService` for Electron Preload | `ipcRenderer` (injectable) |
| `@sovea/electron-ipc-service/testing` | `createTestEnv` in-memory test harness | None |

## Define a schema

Declare your IPC contract as a plain TypeScript `interface` or `type` (no
helper wrapper required). All top-level sections are optional:

```typescript
// ipc-schema.ts
export interface AppIpc {
  // Handled by Main, called by Preload
  main: {
    requests: {
      ping: (message: string) => string;
      getUser: (id: string) => { id: string; name: string };
    };
    events: {
      log: (level: 'info' | 'warn', message: string) => void;
    };
  };

  // Common channels shared by all renderers (broadcastable via `events`)
  renderer: {
    requests: {
      health: () => 'ready';
    };
    events: {
      themeChanged: (theme: 'light' | 'dark') => void;
    };
  };

  // Role-specific renderer channels
  // - Omit `key` for singleton windows (e.g. 'settings')
  // - Specify `key` for multi-instance windows (e.g. 'editor')
  renderers: {
    main: {
      events: {
        focusSearch: () => void;
      };
    };
    editor: {
      key: { workspaceId: string };
      requests: {
        getSelection: () => string;
      };
      events: {
        reloadBuffer: () => void;
      };
    };
    settings: {
      requests: {
        readSettings: () => { theme: string };
      };
    };
  };

  // Logical broadcast scopes ('all' is built-in)
  // - Use `void` for valueless scopes
  // - Use any structured-clone value type for parameterized scopes
  scopes: {
    workspace: string;
    activeWindow: void;
  };
}
```

Compile-time guards ensure:

- Every channel entry in `requests` / `events` is a function.
- Role-specific channels in `renderers[role]` cannot collide with common
  channels in `renderer`.
- `scopes` cannot redeclare the built-in `'all'` scope.
- Request and event channels use separate wire namespaces (`main:req:`,
  `main:evt:`, `renderer:req:`, `renderer:evt:`), so the same channel name can
  exist in both `requests` and `events` without colliding.

## Simple usage (Main <-> Preload)

For apps that only need Renderer -> Main calls, declare just `main`:

```typescript
// ipc-schema.ts
export interface SimpleIpc {
  main: {
    requests: {
      ping: (message: string) => string;
    };
    events: {
      notify: (message: string) => void;
    };
  };
}
```

### Main process

```typescript
// main.ts
import { createService } from '@sovea/electron-ipc-service/main';
import type { SimpleIpc } from './ipc-schema.js';

const ipc = createService<SimpleIpc>();

const offPing = ipc.handle('ping', (ctx, message) => {
  return `pong:${message} (from ${ctx.source.webContentsId})`;
});

const offNotify = ipc.on('notify', (ctx, message) => {
  console.log(ctx.source.webContentsId, message);
});

// Clean up individual listeners or dispose the whole service:
offPing();
offNotify();
ipc.dispose();
```

### Preload script

```typescript
// preload.ts
import { contextBridge } from 'electron';
import { createService } from '@sovea/electron-ipc-service/preload';
import type { SimpleIpc } from './ipc-schema.js';

const ipc = createService<SimpleIpc>();

const appApi = {
  ping: (message: string) => ipc.invoke('ping', message),
  pingFast: (message: string) =>
    ipc.with({ timeout: 1_000 }).invoke('ping', message),
  notify: (message: string) => ipc.send('notify', message),
};

contextBridge.exposeInMainWorld('appApi', appApi);
```

Do not expose the service or Electron's `ipcRenderer` directly to a renderer
page; expose only narrow, application-specific functions through
`contextBridge`.

## Multi-renderer routing & scoped broadcast

### Main process

Provide `resolveTarget` (object map by role, or function) and `resolveScope`
(object map by scope name, or function):

```typescript
// main.ts
import { createService } from '@sovea/electron-ipc-service/main';
import type { AppIpc } from './ipc-schema.js';

const ipc = createService<AppIpc>({
  resolveTarget: {
    main: () => windowManager.getMainId(),
    settings: () => windowManager.getSettingsId(),
    editor: ({ workspaceId }) => windowManager.getEditorId(workspaceId),
  },
  resolveScope: {
    all: () => windowManager.getAllIds(),
    activeWindow: () => windowManager.getFocusedIds(),
    workspace: (workspaceId) => windowManager.getWorkspaceIds(workspaceId),
  },
  // Optional centralized authorization hook:
  authorize: ({ action, channel, source, target, scope }) => {
    // Validate caller permissions before handling/routing/broadcasting
    return true;
  },
});

// Main -> Renderer request
const selection = await ipc
  .to('editor', { workspaceId: 'ws-1' })
  .invoke('getSelection');

// Main -> Renderer one-way event
ipc.to('settings').send('themeChanged', 'dark');
ipc.to('editor', { workspaceId: 'ws-1' }).send('reloadBuffer');

// Main -> Renderer broadcast (reaches ALL resolved targets)
ipc.broadcast('themeChanged', 'dark');
ipc.scope('workspace', 'ws-1').broadcast('themeChanged', 'dark');
ipc.scope('activeWindow').broadcast('themeChanged', 'dark');
```

When `resolveTarget` is configured, Renderer -> Renderer routing is enabled by
default (`allowRendererRouting: true`). When `resolveScope` is configured,
Renderer-initiated broadcasts are enabled by default
(`allowRendererBroadcast: true`). You can set either flag to `false` if only
Main should send/broadcast to renderers.

### Preload script (with renderer role)

Pass the current window's role as the second type parameter:

```typescript
// preload-main.ts
import { createService } from '@sovea/electron-ipc-service/preload';
import type { AppIpc } from './ipc-schema.js';

const ipc = createService<AppIpc, 'main'>();

// Preload -> Main
const pong = await ipc.invoke('ping', 'hello');
ipc.send('log', 'info', 'mounted');

// Preload -> another Renderer (routed via Main)
const settings = await ipc.to('settings').invoke('readSettings');
const selection = await ipc
  .to('editor', { workspaceId: 'ws-1' })
  .with({ timeout: 2_000 })
  .invoke('getSelection');

ipc.to('editor', { workspaceId: 'ws-1' }).send('reloadBuffer');

// Direct webContentsId targeting (common channels stay strictly typed;
// role-specific channels fall back to unknown)
const health = await ipc.to({ webContentsId: 42 }).invoke('health');

// Broadcast from Preload (source renderer is excluded automatically)
ipc.broadcast('themeChanged', 'dark');
ipc.scope('workspace', 'ws-1').broadcast('themeChanged', 'dark');
ipc.scope('activeWindow').broadcast('themeChanged', 'dark');

// Handle incoming requests & events for this renderer
ipc.handle('health', () => 'ready');
ipc.on('themeChanged', (ctx, theme) => {
  if (ctx.delivery.kind === 'broadcast') {
    console.log('broadcast scope:', ctx.delivery.scope, theme);
  }
});
```

### Target addressing rules

- `ipc.to('settings')` — singleton role (no `key` in schema).
- `ipc.to('editor', { workspaceId: 'ws-1' })` — multi-instance role (`key`
  declared in schema); TypeScript requires the matching key argument.
- `ipc.to({ webContentsId })` — direct numeric target. Common channels from
  `renderer` retain exact parameter and return types; role-specific channels
  fall back to `unknown`.
- On Preload, singleton self-targeting is disallowed at compile time, while
  keyed roles (e.g., one `editor` instance messaging another `editor` instance)
  are allowed.

## Call options: `timeout` and `AbortSignal`

Use `.with({ timeout, signal })` anywhere in the chain (before or after
`.to(...)`):

```typescript
const controller = new AbortController();

await ipc.with({ timeout: 2_000, signal: controller.signal }).invoke('ping', 'hi');

await ipc
  .to('editor', { workspaceId: 'ws-1' })
  .with({ timeout: 1_500, signal: controller.signal })
  .invoke('getSelection');

// Chained `.with()` calls merge options (inner overrides outer):
const fastIpc = ipc.with({ timeout: 500 });
await fastIpc.to('settings').invoke('readSettings');
```

Timeout rules:

- omitted: uses `requestTimeout` (defaults to `5000` ms)
- `0`: disables the timeout
- positive finite number: overrides the timeout
- negative or non-finite number: rejects with `IPC_PROTOCOL_ERROR`

Aborting `signal` rejects immediately with `IpcError` (`code: 'IPC_ABORTED'`).

The timeout budget includes authorization. Main tracks each operation while
`authorize` is pending and provides the same local `signal` to authorization
and the handler. Request handlers, connect handlers, and wrapped port RPC
handlers receive `ctx.signal`. Forward it to cancellable work.

```typescript
ipc.handle('load', async ({ signal }, key) => {
  const value = await readDocument(key, { signal });
  signal.throwIfAborted();
  return value;
});
```

Cancellation travels through Main to a routed target. Each hop owns its
request ID. An abort, timeout, or disconnect releases pending work even
when a handler ignores its signal. Cancellation is cooperative and cannot
undo side effects. A connect signal covers the handshake only. Once the
connection succeeds, its owner closes the port explicitly. Closing a wrapped
port aborts its active incoming RPC handlers. Event delivery is one-way.

Update Main, Preload and port peers together. The package and protocol numbers are
unchanged. Direct calls now carry a request envelope, routed calls include
an originating request ID, and wrapped ports understand a cancel frame.
Applications using the service API keep the same call syntax. Custom wire
adapters must forward the new metadata and cancellation messages.

## MessagePort channels & `Transferable` streams

For high-frequency streams, zero-copy binary payloads (`ArrayBuffer`,
`ImageBitmap`, nested `MessagePort`), or direct Renderer <-> `UtilityProcess`
links (such as local LLM inference or audio/video engines), declare a `ports`
section on `main`, `renderer`, or any role in `renderers`:

```typescript
// ipc-schema.ts
export interface LlmStreamPort {
  // Optional handshake arguments passed to connect(...) / onConnect(...)
  init: (modelId: string) => void;
  // Handled by the onConnect side (server), called by the connect side (client)
  server: {
    requests: {
      generate: (prompt: string) => { totalTokens: number };
    };
    events: {
      cancel: () => void;
    };
  };
  // Handled by the connect side (client), called by the onConnect side (server)
  client: {
    events: {
      token: (chunk: string) => void;
    };
  };
}

export interface StreamIpc {
  main: {
    ports: {
      llmStream: LlmStreamPort;
    };
  };
  renderers: {
    editor: {
      key: string;
      ports: {
        canvasFrames: {
          init: (fps: number) => void;
          server: {
            requests: {
              processFrame: (buf: ArrayBuffer) => ArrayBuffer;
            };
            events: {
              frame: (buf: ArrayBuffer) => void;
            };
          };
          client: {
            events: {
              ack: (byteLength: number) => void;
            };
          };
        };
      };
    };
  };
}
```

### Connecting & handing off to `UtilityProcess`

`connect()` returns a raw `MessagePort` (on Preload) or `MessagePortMain` (on
Main), and `onConnect()` receives the peer raw port. Because the handshake
returns raw ports, Main can either consume the port directly **or** transfer it
in one line to a `UtilityProcess` so streaming data bypasses Main completely:

```typescript
// main.ts
import { utilityProcess } from 'electron';
import { createService } from '@sovea/electron-ipc-service/main';
import type { StreamIpc } from './ipc-schema.js';

const llmWorker = utilityProcess.fork('./llm-worker.js');
const ipc = createService<StreamIpc>({
  resolveTarget: { editor: (id) => editorWindows.get(id) },
});

ipc.onConnect('llmStream', (_ctx, port, modelId) => {
  // Hand off directly to UtilityProcess — zero per-token overhead in Main!
  llmWorker.postMessage({ type: 'attach-llm', modelId }, [port]);
});
```

```typescript
// llm-worker.ts (UtilityProcess — zero Electron runtime import needed)
import { wrapPort } from '@sovea/electron-ipc-service';
import type { LlmStreamPort } from './ipc-schema.js';

process.parentPort.on('message', (event) => {
  if (event.data?.type !== 'attach-llm') return;
  const port = wrapPort<LlmStreamPort, 'server'>(event.ports[0]);

  port.handle('generate', async (_ctx, prompt) => {
    for await (const chunk of runLocalModel(event.data.modelId, prompt)) {
      port.send('token', chunk);
    }
    return { totalTokens: 128 };
  });
});
```

```typescript
// preload.ts (or forward the raw MessagePort via window.postMessage to Main World)
import { wrapPort } from '@sovea/electron-ipc-service';
import { createService } from '@sovea/electron-ipc-service/preload';
import type { LlmStreamPort, StreamIpc } from './ipc-schema.js';

const ipc = createService<StreamIpc, 'editor'>();

const rawPort = await ipc.connect('llmStream', 'qwen-7b');
const port = wrapPort<LlmStreamPort, 'client'>(rawPort);

port.on('token', (_ctx, chunk) => console.log(chunk));
const summary = await port.invoke('generate', 'Explain MessagePort');
port.close('done');
```

### Renderer <-> Renderer direct `Transferable`

Renderers can open direct peer-to-peer ports via Main (`ipc.to(...).connect(...)`).
After the handshake, messages and `Transferable` buffers flow directly between
the two renderer processes without passing through Main:

```typescript
// Caller renderer
const rawPeer = await ipc.to('editor', 'doc-2').connect('canvasFrames', 60);
const peer = wrapPort<
  StreamIpc['renderers']['editor']['ports']['canvasFrames'],
  'client'
>(rawPeer);

const frame = new ArrayBuffer(1024 * 1024);
peer.with({ transfer: [frame] }).send('frame', frame);
// frame.byteLength === 0 (zero-copy ownership transferred)

const processed = await peer
  .with({ transfer: [inputBuf], timeout: 2_000 })
  .invoke('processFrame', inputBuf);

// Target renderer (inside onConnect)
ipc.onConnect('canvasFrames', (_ctx, rawPort, fps) => {
  const port = wrapPort<
    StreamIpc['renderers']['editor']['ports']['canvasFrames'],
    'server'
  >(rawPort);
  port.handle('processFrame', (reqCtx, buf) => {
    const out = transform(buf);
    reqCtx.transfer(out); // transfer reply buffer zero-copy
    return out;
  });
});
```

`wrapPort` works identically on DOM `MessagePort`, Electron `MessagePortMain`,
Web Workers, and Node.js `worker_threads.MessagePort`:

- `autoStart` defaults to `true` and starts on a microtask so synchronous
  `on()` / `handle()` registrations never miss buffered messages (pass
  `{ autoStart: false }` and call `port.start()` manually for async setup).
- `port.close(reason?)` notifies the remote peer via `port.onClose(({ remote, reason }) => ...)` and rejects all in-flight/subsequent calls with `IPC_PORT_CLOSED`.
- If an `onConnect` handler throws or rejects, Main closes both ends of the
  `MessageChannelMain` cleanly and rejects the caller's `connect()` with
  `IpcRemoteError`.
- **Electron `Transferable` note**: Zero-copy `ArrayBuffer` / `ImageBitmap`
  transfer via `.with({ transfer })` and `ctx.transfer(...)` works whenever both
  ends are DOM `MessagePort`s (Renderer <-> Renderer, Renderer <-> Web Worker).
  When one end is Electron's `MessagePortMain` (Main or `UtilityProcess`), pass
  `ArrayBuffer` / `Uint8Array` payloads directly without adding `ArrayBuffer` to
  `transfer` — Electron's `MessagePortMain` only supports transferring
  `MessagePort` instances.

## Handler context

All handlers and listeners receive `(ctx, ...args)` (and `onConnect` handlers
receive `(ctx, port, ...initArgs)`):

- `MainRequestContext<C>`: `{ kind: 'request', channel, source: { kind: 'renderer', webContentsId }, event, signal }`
- `MainEventContext<C>`: `{ kind: 'event', channel, source: { kind: 'renderer', webContentsId }, event }`
- `MainConnectContext<C>`: `{ kind: 'connect', channel, source: { kind: 'renderer', webContentsId }, event, signal }`
- `RendererRequestContext<C>`: `{ kind: 'request', channel, source: { kind: 'main' } | { kind: 'renderer', webContentsId }, event, signal }`
- `RendererEventContext<C, S>`: `{ kind: 'event', channel, source, delivery, event }`
  - `delivery`: `{ kind: 'direct' }` or `{ kind: 'broadcast', scope }`
  - `scope`: `{ name: 'all' }`, `{ name: 'activeWindow' }`, or `{ name: 'workspace', value: string }`
- `RendererConnectContext<C>`: `{ kind: 'connect', channel, source: { kind: 'main' } | { kind: 'renderer', webContentsId }, event, signal }`

## Errors & lifecycle

Import error classes and codes from the root entry point (safe in Main, Preload,
Renderer, Web Workers, and `UtilityProcess`):

```typescript
import {
  IpcError,
  IpcErrorCode,
  IpcRemoteError,
  IpcTimeoutError,
} from '@sovea/electron-ipc-service';
```

Stable `IpcErrorCode` values:

- `IPC_ABORTED` — caller aborted via `AbortSignal`
- `IPC_FORBIDDEN` — rejected by `mainFrameOnly` or `authorize`
- `IPC_HANDLER_ALREADY_REGISTERED` — duplicate request or connect handler for the same channel
- `IPC_INVALID_TARGET` — invalid target selector, missing resolver, or invalid target ID
- `IPC_PORT_CLOSED` — `IpcPort` was closed locally or by the remote peer
- `IPC_PROTOCOL_ERROR` — malformed envelope, invalid timeout, or missing handler
- `IPC_REMOTE_ERROR` — uncaught error thrown by a remote handler (`IpcRemoteError`)
- `IPC_SERIALIZATION_ERROR` — payload/reply could not be structured-cloned
- `IPC_SERVICE_DISPOSED` — service was disposed while a request was in flight or before a call
- `IPC_TARGET_NOT_FOUND` — target did not resolve, was closed/destroyed, crashed, or navigated away
- `IPC_TIMEOUT` — request exceeded timeout (`IpcTimeoutError`)

Lifecycle guarantees:

- Registration methods (`handle`, `handleOnce`, `on`, `once`, `onConnect`,
  `onConnectOnce`) return an idempotent `Unsubscribe` function.
- A one-shot registration is claimed just before its handler runs. Invalid
  and denied messages leave it available. Among concurrent calls the first
  live, authorized claimant wins. A handler that throws still consumes it.
- `dispose()` removes all handlers, listeners, and internal channels owned by
  that service and rejects all locally pending requests and connections with
  `IPC_SERVICE_DISPOSED`.
- In-flight routed requests and `connect()` calls reject immediately with
  `IPC_TARGET_NOT_FOUND` if the target `WebContents` is destroyed, crashes
  (`render-process-gone`), or performs a main-frame cross-document navigation
  (`did-start-navigation`).
- Replies are accepted only from the expected target `webContentsId`.
- If a schema has only `main` (no routing / broadcast configured), zero
  internal routing system channels are registered on `ipcMain`. A namespaced
  cancellation listener is active while renderer calls are in flight.

## Security

- **`mainFrameOnly`** defaults to `true` on Main: messages from subframes
  (`iframe` / `<webview>`) are rejected with `IPC_FORBIDDEN`. Set
  `mainFrameOnly: false` only if you intentionally handle subframe IPC.
- **`authorize`** provides a centralized hook on Main for every `request`,
  `event`, `connect`, `route-request`, `route-event`, `route-connect`, and
  `broadcast`.
- **`namespace`** (default `'default'`) scopes wire channels to
  `@sovea/ipc:<namespace>:*` so multiple services can coexist cleanly. Do not
  treat `namespace` as a security boundary.
- Always validate untrusted IPC arguments at runtime and expose minimal APIs
  via `contextBridge`.

## Testing without Electron

Use `@sovea/electron-ipc-service/testing` to run fast, deterministic unit tests
for your IPC contracts, handlers, and `MessagePort` streams in plain Node.js —
no Electron binary needed:

```typescript
import { wrapPort } from '@sovea/electron-ipc-service';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';
import type { AppIpc } from './ipc-schema.js';

const env = createTestEnv();

const editorWin = env.createWindow({ id: 10 });
const mainWin = env.createWindow({ id: 1 });

const main = env.createMainService<AppIpc>({
  resolveTarget: {
    main: () => mainWin.id,
    editor: () => editorWin.id,
  },
  resolveScope: {
    all: () => [mainWin.id, editorWin.id],
  },
});

const editorIpc = editorWin.createPreloadService<AppIpc, 'editor'>();
const mainWinIpc = mainWin.createPreloadService<AppIpc, 'main'>();

editorIpc.handle('getSelection', () => 'selected text');

const result = await mainWinIpc
  .to('editor', { workspaceId: 'ws-1' })
  .invoke('getSelection');
// => 'selected text'

// Simulate window lifecycle events:
editorWin.navigate('https://example.com'); // rejects in-flight requests/connects
editorWin.destroy();

mainWinIpc.dispose();
editorIpc.dispose();
main.dispose();
```

## Compatibility

- Electron: `>=28.0.0`
- Node.js: `^18.0.0 || >=20.0.0`
- Module formats: ESM (`import`) and CommonJS (`require`)
- Runtime dependencies: `0`

## License

[MIT](./LICENSE)
