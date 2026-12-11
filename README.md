# Electron IPC Service

Type-safe request-response, event, routing, and scoped broadcast IPC for
Electron main and preload processes — with zero runtime dependencies, dual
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
| `@sovea/electron-ipc-service` | Shared types, error classes (`IpcError`, `IpcTimeoutError`, `IpcRemoteError`), and `IpcErrorCode` | None (renderer / shared-safe) |
| `@sovea/electron-ipc-service/main` | `createService` for Electron Main | `ipcMain`, `webContents` (lazy / injectable) |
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

## Handler context

All handlers and listeners receive `(ctx, ...args)`:

- `MainRequestContext<C>`: `{ kind: 'request', channel, source: { kind: 'renderer', webContentsId }, event }`
- `MainEventContext<C>`: `{ kind: 'event', channel, source: { kind: 'renderer', webContentsId }, event }`
- `RendererRequestContext<C>`: `{ kind: 'request', channel, source: { kind: 'main' } | { kind: 'renderer', webContentsId }, event }`
- `RendererEventContext<S, C>`: `{ kind: 'event', channel, source, delivery, event }`
  - `delivery`: `{ kind: 'direct' }` or `{ kind: 'broadcast', scope }`
  - `scope`: `{ name: 'all' }`, `{ name: 'activeWindow' }`, or `{ name: 'workspace', value: string }`

## Errors & lifecycle

Import error classes and codes from the root entry point (safe in Main, Preload,
and Renderer):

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
- `IPC_HANDLER_ALREADY_REGISTERED` — duplicate request handler for the same channel
- `IPC_INVALID_TARGET` — invalid target selector, missing resolver, or invalid target ID
- `IPC_PROTOCOL_ERROR` — malformed envelope, invalid timeout, or missing handler
- `IPC_REMOTE_ERROR` — uncaught error thrown by a remote handler (`IpcRemoteError`)
- `IPC_SERIALIZATION_ERROR` — payload/reply could not be structured-cloned
- `IPC_SERVICE_DISPOSED` — service was disposed while a request was in flight or before a call
- `IPC_TARGET_NOT_FOUND` — target did not resolve, was closed/destroyed, crashed, or navigated away
- `IPC_TIMEOUT` — request exceeded timeout (`IpcTimeoutError`)

Lifecycle guarantees:

- Registration methods (`handle`, `handleOnce`, `on`, `once`) return an
  idempotent `Unsubscribe` function.
- `dispose()` removes all handlers, listeners, and internal channels owned by
  that service and rejects all locally pending requests with
  `IPC_SERVICE_DISPOSED`.
- In-flight routed requests reject immediately with `IPC_TARGET_NOT_FOUND` if
  the target `WebContents` is destroyed, crashes (`render-process-gone`), or
  performs a main-frame cross-document navigation (`did-start-navigation`).
- Replies are accepted only from the expected target `webContentsId`.
- If a schema has only `main` (no routing / broadcast configured), zero
  internal system channels are registered on `ipcMain`.

## Security

- **`mainFrameOnly`** defaults to `true` on Main: messages from subframes
  (`iframe` / `<webview>`) are rejected with `IPC_FORBIDDEN`. Set
  `mainFrameOnly: false` only if you intentionally handle subframe IPC.
- **`authorize`** provides a centralized hook on Main for every `request`,
  `event`, `route-request`, `route-event`, and `broadcast`.
- **`namespace`** (default `'default'`) scopes wire channels to
  `@sovea/ipc:<namespace>:*` so multiple services can coexist cleanly. Do not
  treat `namespace` as a security boundary.
- Always validate untrusted IPC arguments at runtime and expose minimal APIs
  via `contextBridge`.

## Testing without Electron

Use `@sovea/electron-ipc-service/testing` to run fast, deterministic unit tests
for your IPC contracts and handlers in plain Node.js — no Electron binary
needed:

```typescript
import { createTestEnv } from '@sovea/electron-ipc-service/testing';
import type { AppIpc } from './ipc-schema.js';

const env = createTestEnv<AppIpc>();

const editor = env.createRenderer('editor', { id: 10 });
const mainWindow = env.createRenderer('main', { id: 1 });

const main = env.createMain({
  resolveTarget: {
    main: () => mainWindow.webContentsId,
    editor: () => editor.webContentsId,
  },
  resolveScope: {
    all: () => [mainWindow.webContentsId, editor.webContentsId],
  },
});

editor.service.handle('getSelection', () => 'selected text');

const result = await mainWindow.service
  .to('editor', { workspaceId: 'ws-1' })
  .invoke('getSelection');
// => 'selected text'

// Simulate window lifecycle events:
editor.navigate('https://example.com'); // rejects in-flight requests
editor.destroy();

env.dispose();
```

## Compatibility

- Electron: `>=28.0.0`
- Node.js: `^18.0.0 || >=20.0.0`
- Module formats: ESM (`import`) and CommonJS (`require`)
- Runtime dependencies: `0`

## License

[MIT](./LICENSE)
