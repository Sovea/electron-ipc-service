# Route messages between windows

Use `to` for one recipient and `scope(...).broadcast` for a group. Main
resolves both to Electron **WebContents IDs**. A renderer request travels
through Main. For a direct link after setup, [open a port](./message-port.md).

The examples use [WorkspaceIpc](./schema.md#workspace-example).

## Resolve windows in Main

Create the two windows and call `registerWorkspace(settings, editor)`
before loading their pages. This example assigns the editor to document
`doc-2` and both windows to workspace `ws-1`. For dynamic windows, maintain
these lookups in your window registry as windows open and close.

```ts
// workspace-main.ts
import { BrowserWindow } from 'electron';
import { createService } from '@sovea/electron-ipc-service/main';
import type { WorkspaceIpc } from './workspace-ipc.js';

export function registerWorkspace(settings: BrowserWindow, editor: BrowserWindow) {
  const settingsId = settings.webContents.id;
  const editorId = editor.webContents.id;
  const ids = [settingsId, editorId];

  const ipc = createService<WorkspaceIpc>({
    resolveTarget: {
      settings: () => settingsId,
      editor: (key) => key === 'doc-2' ? editorId : undefined,
    },
    resolveScope: {
      all: () => ids,
      workspace: (id) => id === 'ws-1' ? ids : [],
      activeWindow: () => {
        const id = BrowserWindow.getFocusedWindow()?.webContents.id;
        return id !== undefined && ids.includes(id) ? [id] : [];
      },
    },
  });

  ipc.on('log', (ctx, message) => {
    if (typeof message === 'string') console.log(ctx.source.webContentsId, message);
  });
  return ipc;
}
```

- `resolveTarget` returns one ID or `undefined` when the window is missing.
  A single resolver function can also accept `(role, ...keyArgs)`.
- `resolveScope` returns an iterable of IDs. A resolver map must include
  `all`. A single function receives `{ channel, scope, source, event }`.
  In a map, a parameterized scope receives its value before that context.
- Configuring these resolvers enables renderer routing and renderer
  broadcasts respectively. To reserve either capability for Main, set
  `allowRendererRouting` or `allowRendererBroadcast` to `false`.
  [Authorize renderer operations](./security.md) when enabling them.

## Receive messages in the editor

When a schema declares roles, pass the current window's role as the second
Preload type argument. It selects the channels available to this window.

```ts
// editor-preload.ts
import { createService } from '@sovea/electron-ipc-service/preload';
import type { WorkspaceIpc } from './workspace-ipc.js';

const ipc = createService<WorkspaceIpc, 'editor'>();

ipc.handle('getSelection', () => window.getSelection()?.toString() ?? '');
ipc.handle('health', () => 'ready' as const);
ipc.on('themeChanged', (ctx, theme) => {
  if (ctx.delivery.kind === 'broadcast') console.log(ctx.delivery.scope);
  document.documentElement.dataset.theme = theme;
});
```

## Call from the settings window

Call `updateWorkspace()` once the editor has registered its handlers.

```ts
// settings-preload.ts
import { createService } from '@sovea/electron-ipc-service/preload';
import type { WorkspaceIpc } from './workspace-ipc.js';

const ipc = createService<WorkspaceIpc, 'settings'>();
ipc.handle('health', () => 'ready' as const);
ipc.handle('readSettings', () => ({ theme: 'dark' }));
ipc.send('log', 'Settings opened');

export async function updateWorkspace() {
  const selection = await ipc.to('editor', 'doc-2')
    .with({ timeout: 1_000 })
    .invoke('getSelection');
  ipc.scope('workspace', 'ws-1').broadcast('themeChanged', 'dark');
  return selection;
}
```

A broadcast from Preload excludes its sender. Main sends to every resolved
recipient once, skips unavailable windows and reports delivery errors through
`onError`. Broadcasts and direct events return no acknowledgement.

## Choose an address

These examples run in Main, using the service above.

| Expression | Destination |
| --- | --- |
| `ipc.to('settings').invoke('readSettings')` | The singleton settings window |
| `ipc.to('editor', 'doc-2').send('reloadBuffer')` | The editor for one document |
| `ipc.to({ webContentsId: 42 }).invoke('health')` | A window whose WebContents ID is already known |
| `ipc.broadcast('themeChanged', 'dark')` | The IDs returned by `all` |
| `ipc.scope('activeWindow').broadcast('themeChanged', 'dark')` | A scope without a value |

Direct ID addressing bypasses role lookup. Common channels retain their types.
Role-specific arguments and request results fall back to `unknown`. TypeScript
prevents a singleton Preload from targeting its own role by name. Keyed
instances can target another window with the same role.

[Back to the README](../README.md)
