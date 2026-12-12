# Test without Electron

`createTestEnv()` connects Main and Preload services in memory. It uses
structured cloning for ordinary IPC data and Node message channels for
ports. The following Node test uses the
[workspace schema](./schema.md#workspace-example). Run the compiled test
with `node --test workspace.test.js` or use your TypeScript test runner.

```ts
// workspace.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IpcErrorCode, IpcRemoteError } from '@sovea/electron-ipc-service';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';
import type { WorkspaceIpc } from './workspace-ipc.js';

test('settings can read the editor selection until the editor closes', async (t) => {
  const env = createTestEnv();
  const settings = env.createWindow();
  const editor = env.createWindow();
  const ids = [settings.id, editor.id];

  const main = env.createMainService<WorkspaceIpc>({
    resolveTarget: {
      settings: () => settings.id,
      editor: (key) => key === 'doc-2' ? editor.id : undefined,
    },
    resolveScope: {
      all: () => ids,
      workspace: (id) => id === 'ws-1' ? ids : [],
      activeWindow: () => [editor.id],
    },
  });
  const caller = settings.createPreloadService<WorkspaceIpc, 'settings'>();
  const peer = editor.createPreloadService<WorkspaceIpc, 'editor'>();
  t.after(() => {
    caller.dispose();
    peer.dispose();
    main.dispose();
  });

  peer.handle('getSelection', () => 'selected text');
  const target = caller.to('editor', 'doc-2');
  assert.equal(await target.invoke('getSelection'), 'selected text');

  editor.destroy();
  await assert.rejects(target.invoke('getSelection'), (error) =>
    error instanceof IpcRemoteError &&
    error.remoteCode === IpcErrorCode.TargetNotFound,
  );
});
```

## Exercise lifecycle changes

| Simulate | Method |
| --- | --- |
| Document replacement | `win.navigate('https://example.com')` |
| Navigation within the same document | `win.navigate('https://example.com/#tab', { isSameDocument: true })` |
| Renderer process loss | `win.crash()` |
| Window destruction | `win.destroy()` |
| A call from a subframe | `win.createSubframePreloadService()` |

To test a pending request, wait for the handler to signal that it started,
then navigate or close the window. Check the call's rejection and the
handler's `signal`. This avoids guessing how long dispatch takes.

Use `env.hasMainHandler(channel)`, `env.mainListenerCount(channel)` and
`win.listenerCount(channel)` to inspect registrations by wire channel.
For actual Preload loading, context isolation and native port transfers,
run the [Electron tests](../CONTRIBUTING.md#electron-e2e).

[Back to the README](../README.md)
