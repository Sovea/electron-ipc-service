# MessagePort channels

Use a [routed request](./routing.md) for a single reply. Open a port when
two endpoints need to exchange many messages, such as image frames or tokens
from a local model. Main handles the connection handshake. After that, the
owners of the two ports communicate directly.

## Define both sides

Declare a port under `main.ports`, `renderer.ports` or a specific role.
The `client` calls `connect`. The `server` receives `onConnect`. Each side
declares the messages it **receives**. Optional `init` arguments are sent
once during setup.

```ts
// stream-ipc.ts
export interface Frames {
  init: (session: string) => void;
  server: {
    requests: { invert: (frame: ArrayBuffer) => ArrayBuffer };
  };
  client: {
    events: { ready: (session: string) => void };
  };
}

export interface StreamIpc {
  main: { ports: { frames: Frames } };
  renderers: { editor: { key: string; ports: { frames: Frames } } };
}
```

## Transfer a frame between two editors

Use this example in place of the workspace service. In Main, map document
IDs to WebContents IDs as described in [routing](./routing.md). Register the
target with `editors.set('doc-2', targetWindow.webContents.id)`. Both editors
load the same Preload. Call `invertFrame` when the destination is ready.

```ts
// stream-main.ts
import { createService } from '@sovea/electron-ipc-service/main';
import type { StreamIpc } from './stream-ipc.js';

export const editors = new Map<string, number>();
export const ipc = createService<StreamIpc>({
  resolveTarget: { editor: (id) => editors.get(id) },
});
```

```ts
// stream-preload.ts
import { wrapPort } from '@sovea/electron-ipc-service';
import { createService } from '@sovea/electron-ipc-service/preload';
import type { Frames, StreamIpc } from './stream-ipc.js';

const ipc = createService<StreamIpc, 'editor'>();

ipc.onConnect('frames', (_ctx, raw, session) => {
  const port = wrapPort<Frames, 'server'>(raw);
  port.handle('invert', (ctx, frame) => {
    const bytes = new Uint8Array(frame);
    for (let i = 0; i < bytes.length; i++) bytes[i] ^= 255;
    ctx.transfer(frame);
    return frame;
  });
  port.send('ready', session);
});

export async function invertFrame(frame: ArrayBuffer) {
  const raw = await ipc.to('editor', 'doc-2').connect('frames', 'preview');
  const port = wrapPort<Frames, 'client'>(raw);
  port.on('ready', (_ctx, session) => console.log(session));
  try {
    return await port.with({ transfer: [frame], timeout: 2_000 })
      .invoke('invert', frame);
  } finally {
    port.close('done');
  }
}
```

The caller transfers ownership of `frame`. Its original buffer becomes
detached. Use the buffer returned by `invertFrame`. For a continuous stream,
open the port once and close it after the last frame. One-way port events
can use `.with({ transfer: [...] }).send(...)` too.

## Hand a port to a utility process

To run the same operation outside the renderer, use
`ipc.connect('frames', 'preview')` in Preload to contact Main. Connect
returns a raw `MessagePort` in Preload or `MessagePortMain` in Main.
Main can wrap the received endpoint locally or hand it to a worker
**before wrapping it**. In an ESM build, call `startFrameWorker()` after
the app is ready and before connecting. Keep the compiled worker beside
`worker-main.js`.

```ts
// worker-main.ts
import { utilityProcess } from 'electron';
import { fileURLToPath } from 'node:url';
import { ipc } from './stream-main.js';

export function startFrameWorker() {
  const file = fileURLToPath(new URL('./frame-worker.js', import.meta.url));
  const worker = utilityProcess.fork(file);
  ipc.onConnect('frames', (_ctx, raw, session) => {
    worker.postMessage({ session }, [raw]);
  });
  return worker;
}
```

```ts
// frame-worker.ts
import { wrapPort } from '@sovea/electron-ipc-service';
import type { Frames } from './stream-ipc.js';

process.parentPort.on('message', ({ data, ports }) => {
  const port = wrapPort<Frames, 'server'>(ports[0]);
  port.handle('invert', (_ctx, frame) => {
    const bytes = new Uint8Array(frame);
    for (let i = 0; i < bytes.length; i++) bytes[i] ^= 255;
    return frame;
  });
  port.send('ready', data.session);
});
```

**Transfer rules differ by endpoint.** Two DOM ports can transfer
`ArrayBuffer` and `ImageBitmap` objects. Electron's `MessagePortMain`
only transfers ports. When Main or a utility process owns one end, send
buffers as ordinary arguments and return values. Use
`await port.invoke('invert', frame)` in this client and omit `ctx.transfer`
in the worker.

## Port lifetime

- `wrapPort` also accepts Web Worker ports and Node.js
  `worker_threads.MessagePort`. Use the root import in workers.
- The wrapper starts on a microtask by default. Register listeners
  synchronously to receive buffered messages. For asynchronous setup,
  pass `{ autoStart: false }` and call `port.start()` when ready.
- If `onConnect` fails, the handshake rejects and the service closes the
  undelivered endpoints. After success, the caller owns the returned port.
- `port.close(reason?)` notifies the peer. Observe closure with
  `port.onClose(({ remote, reason }) => …)`. Pending and subsequent requests
  fail with `IPC_PORT_CLOSED`. Closing also aborts incoming handlers.
- Port requests have their own [timeout and cancellation](./cancellation.md).
  The original connection signal covers only the handshake.

[Back to the README](../README.md)
