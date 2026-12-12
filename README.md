# Electron IPC Service

A unified communication layer for Electron applications.

Communicate with the main process, target individual windows, or broadcast
to groups of windows through a consistent API.

```ts
const selection = await ipc.to('editor', 'doc-2').invoke('getSelection');
```

- Use requests for replies and events for one-way notifications.
- Address windows by role and instance key.
- Cancel pending calls with a timeout or an `AbortSignal`.
- Open a direct `MessagePort` for streams and transferable buffers.
- Check channel names, arguments and return types with a shared TypeScript contract.
- Test handlers and window lifecycles in Node.js without launching Electron.

## Install

```sh
npm install @sovea/electron-ipc-service
```

Requires Electron 28 or later. Supports ESM and CommonJS with zero runtime
dependencies. See [compatibility and entry points](./docs/api-reference.md#entry-points).

## Quick start

In an existing Electron app, send a message from the page to Main and read
the reply. The example assumes your window loads a Preload script with
context isolation enabled.

### 1. Share the channel type

```ts
// ipc-schema.ts
export interface AppIpc {
  main: {
    requests: {
      ping: (message: string) => string;
    };
  };
}
```

### 2. Register the handler in Main

Run this once before opening the window. Keep the handler registered while
the app is running.

```ts
// main.ts
import { app } from 'electron';
import { createService } from '@sovea/electron-ipc-service/main';
import type { AppIpc } from './ipc-schema.js';

const ipc = createService<AppIpc>();

ipc.handle('ping', (_ctx, message) => {
  if (typeof message !== 'string') throw new TypeError('Expected a string');
  return `pong:${message}`;
});

app.once('will-quit', () => ipc.dispose());
```

### 3. Expose one function from Preload

```ts
// preload.ts
import { contextBridge } from 'electron';
import { createService } from '@sovea/electron-ipc-service/preload';
import type { AppIpc } from './ipc-schema.js';

const ipc = createService<AppIpc>();

contextBridge.exposeInMainWorld('appApi', {
  ping: (message: string) => ipc.invoke('ping', message),
});
```

For a sandboxed Preload, bundle the library into your CommonJS Preload
script and leave `electron` external. Keep the IPC service private.
[Restrict callers and validate inputs](./docs/security.md) before exposing
privileged operations.

### 4. Check the reply

Run this in the renderer's DevTools console after the page loads.

```js
await window.appApi.ping('hello')
// "pong:hello"
```

In Preload, `ipc.invoke('ping', 'hello')` returns a `Promise<string>`.
TypeScript flags `ipc.invoke('ping', 42)` at compile time. For the same
checks on the page, [declare the window API](./docs/schema.md#type-the-page-api).

## Working with multiple windows

With the [workspace schema](./docs/schema.md#workspace-example) and
[Main resolvers](./docs/routing.md#resolve-windows-in-main), the settings
window's Preload can target one editor or notify an entire workspace.

```ts
// Ask one editor for its selection. The result is a string.
const selection = await ipc.to('editor', 'doc-2')
  .with({ timeout: 1_000 })
  .invoke('getSelection');

// Notify the other windows in this workspace.
ipc.scope('workspace', 'ws-1').broadcast('themeChanged', 'dark');
```

## Documentation

The guides live in the [GitHub repository](https://github.com/Sovea/electron-ipc-service).

| Task | Guide |
| --- | --- |
| Define channels and type the page API | [Schema](./docs/schema.md) |
| Target windows and broadcast events | [Routing](./docs/routing.md) |
| Stop pending requests and long-running work | [Timeouts and cancellation](./docs/cancellation.md) |
| Transfer buffers or connect a utility process | [MessagePort](./docs/message-port.md) |
| Restrict access to Main | [Security](./docs/security.md) |
| Simulate windows, reloads and crashes | [Testing](./docs/testing.md) |
| Look up imports, options, handler contexts and error codes | [API reference](./docs/api-reference.md) |

## License

[MIT](./LICENSE)
