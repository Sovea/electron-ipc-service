# Restrict access to Main

A TypeScript schema checks callers during development. Main still receives
runtime data from a renderer. Decide which document can perform each
operation, then validate the operation's arguments.

## Keep the page API narrow

Expose application functions through `contextBridge`, as in the
[quick start](../README.md#quick-start). Keep `ipcRenderer`, the service,
Electron event objects and arbitrary channel selection inside Preload.
A page that needs to refresh a document can call `refresh()` without getting
to choose the destination window or IPC channel.

## Authorize the sender

Main checks the sending frame before running `authorize`. The default
`mainFrameOnly: true` rejects subframes and detached frames. Turning it off
also lets subframes reach your authorization policy. A main frame can still
navigate to an unexpected page.

This alternative to the quick-start Main handler accepts only `ping` from
one window at an exact, application-controlled URL. Call it before loading
the page. Supply the expected URL from Main's configuration.

```ts
// trusted-main.ts
import type { BrowserWindow } from 'electron';
import { createService } from '@sovea/electron-ipc-service/main';
import type { AppIpc } from './ipc-schema.js';

export function installPing(win: BrowserWindow, expectedUrl: string) {
  const ipc = createService<AppIpc>({
    authorize: ({ action, channel, event }) =>
      action === 'request' &&
      channel === 'ping' &&
      event.sender === win.webContents &&
      event.senderFrame?.url === expectedUrl,
  });

  ipc.handle('ping', (_ctx, message) => {
    if (typeof message !== 'string' || message.length > 256) {
      throw new TypeError('Expected a short message');
    }
    return `pong:${message}`;
  });

  win.once('closed', () => ipc.dispose());
}
```

The hook can return a boolean or a promise. Returning `false` denies the
operation with `IPC_FORBIDDEN`. A request caller receives that code in
[`IpcRemoteError.remoteCode`](./api-reference.md#error-codes). Use the
hook's [signal](./cancellation.md) for asynchronous permission checks.

## Check the destination too

| Renderer action | What Main can check in `authorize` |
| --- | --- |
| `request`, `event`, `connect` | `channel`, `source.webContentsId` and `event.senderFrame` |
| `route-request`, `route-event`, `route-connect` | Also `target`, either a role and optional key or a direct WebContents ID |
| `broadcast` | Also `scope.name` and, where applicable, `scope.value` |

- Check access to the requested resource even for direct ID targets. Direct
  IDs skip role resolution. Validate keys and scope values before using them.
- Keep renderer routing or broadcast disabled if only Main needs it.
  See [resolver defaults](./routing.md#resolve-windows-in-main).
- Validate business arguments in the handler. The authorization hook gets
  operation metadata and no business arguments.
- After a direct port is handed off, messages bypass Main. Validate them at
  the receiving endpoint. Grant the port only to an authorized peer.
- `namespace` separates channel names. It grants no permissions.

[Back to the README](../README.md)
