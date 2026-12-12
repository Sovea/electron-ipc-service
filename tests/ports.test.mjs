import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  IpcError,
  IpcErrorCode,
  IpcRemoteError,
  IpcTimeoutError,
  wrapPort,
} from '@sovea/electron-ipc-service';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';

const require = createRequire(import.meta.url);

function flushMicrotasks(ms = 15) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createElectronStyleMainPortPair() {
  class MockMessagePortMain extends EventEmitter {
    peer = null;
    started = false;
    closed = false;
    queue = [];

    postMessage(data, transfer = []) {
      if (this.closed) {
        return;
      }
      const peer = this.peer;
      if (!peer || peer.closed) {
        return;
      }
      const event = {
        data: structuredClone(data),
        ports: Array.isArray(transfer) ? [...transfer] : [],
      };
      queueMicrotask(() => {
        if (peer.closed) return;
        if (peer.started) {
          peer.emit('message', event);
        } else {
          peer.queue.push(event);
        }
      });
    }

    start() {
      if (this.started || this.closed) return;
      this.started = true;
      const queued = this.queue.splice(0);
      for (const event of queued) {
        this.emit('message', event);
      }
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.queue.length = 0;
      const peer = this.peer;
      if (peer && !peer.closed) {
        queueMicrotask(() => {
          peer.emit('close');
        });
      }
    }
  }

  const port1 = new MockMessagePortMain();
  const port2 = new MockMessagePortMain();
  port1.peer = port2;
  port2.peer = port1;
  return { port1, port2 };
}

describe('@sovea/electron-ipc-service MessagePort & wrapPort suite', () => {
  it('exports wrapPort and PortClosed from CommonJS root entrypoint', () => {
    const rootCjs = require('@sovea/electron-ipc-service');
    assert.equal(typeof rootCjs.wrapPort, 'function');
    assert.equal(rootCjs.IpcErrorCode.PortClosed, 'IPC_PORT_CLOSED');
  });

  it('registers zero port listeners when ports are unused', () => {
    const env = createTestEnv();
    const main = env.createMainService();
    const win = env.createWindow();
    const preload = win.createPreloadService();

    assert.equal(
      env.hasMainHandler('@sovea/ipc:default:sys:connect-to'),
      false,
    );
    assert.equal(win.listenerCount('@sovea/ipc:default:sys:port-accept'), 0);

    preload.dispose();
    main.dispose();
  });

  it('supports Preload -> Main connect/onConnect, early buffered messages, and UtilityProcess-style forwarding', async () => {
    const env = createTestEnv();
    const main = env.createMainService();
    const win = env.createWindow();
    const preload = win.createPreloadService();

    const receivedTokens = [];
    let workerPort;

    // Simulate Main handing off port2 directly to a UtilityProcess / worker without wrapping in Main
    const offConnect = main.onConnect('llmStream', (ctx, port2, modelId) => {
      assert.equal(ctx.kind, 'connect');
      assert.equal(ctx.channel, 'llmStream');
      assert.deepEqual(ctx.source, {
        kind: 'renderer',
        webContentsId: win.id,
      });
      assert.equal(modelId, 'qwen-7b');

      // Wrap in simulated worker side and send an immediate greeting before connect() even resolves
      workerPort = wrapPort(port2);
      workerPort.send('token', `ready:${modelId}`);
      workerPort.handle('generate', async (_reqCtx, prompt) => {
        workerPort.send('token', `chunk:${prompt}`);
        const approved = await workerPort.invoke('confirmTool', 'readFile');
        return { approved, totalTokens: prompt.length };
      });
    });

    const rawClientPort = await preload.connect('llmStream', 'qwen-7b');
    const clientPort = wrapPort(rawClientPort);
    clientPort.on('token', (_ctx, chunk) => {
      receivedTokens.push(chunk);
    });
    clientPort.handle('confirmTool', (_ctx, tool) => tool === 'readFile');

    const result = await clientPort.invoke('generate', 'hello');
    assert.deepEqual(result, { approved: true, totalTokens: 5 });
    await flushMicrotasks();
    assert.deepEqual(receivedTokens, ['ready:qwen-7b', 'chunk:hello']);

    // onConnectOnce unregisters after first connection
    let onceCount = 0;
    main.onConnectOnce('ephemeral', (_ctx, port2) => {
      onceCount += 1;
      const p = wrapPort(port2);
      p.handle('ping', () => 'pong');
    });
    const ephemeralRaw = await preload.connect('ephemeral');
    const ephemeral = wrapPort(ephemeralRaw);
    assert.equal(await ephemeral.invoke('ping'), 'pong');
    assert.equal(onceCount, 1);
    await assert.rejects(
      () => preload.connect('ephemeral'),
      (err) => err instanceof IpcError,
    );

    ephemeral.close();
    clientPort.close();
    workerPort?.close();
    offConnect();
    preload.dispose();
    main.dispose();
  });

  it('supports Main -> Renderer connect/onConnect and direct webContentsId target', async () => {
    const env = createTestEnv();
    const win = env.createWindow();
    const main = env.createMainService({
      resolveTarget: { editor: () => win.id },
    });
    const preload = win.createPreloadService();

    let rendererPort;
    preload.onConnect('telemetry', (ctx, port2, topic) => {
      assert.equal(ctx.kind, 'connect');
      assert.equal(ctx.channel, 'telemetry');
      assert.deepEqual(ctx.source, { kind: 'main' });
      assert.equal(topic, 'gpu');

      rendererPort = wrapPort(port2);
      rendererPort.handle('getRate', () => 60);
    });

    const mainRawPort = await main.to('editor').connect('telemetry', 'gpu');
    const mainPort = wrapPort(mainRawPort);
    assert.equal(await mainPort.invoke('getRate'), 60);

    // Also works via direct webContentsId and onConnectOnce
    preload.onConnectOnce('onceStream', (_ctx, port2) => {
      const p = wrapPort(port2);
      p.handle('who', () => 'renderer');
    });
    const directRaw = await main
      .to({ webContentsId: win.id })
      .connect('onceStream');
    const directPort = wrapPort(directRaw);
    assert.equal(await directPort.invoke('who'), 'renderer');

    directPort.close();
    mainPort.close();
    rendererPort?.close();
    preload.dispose();
    main.dispose();
  });

  it('supports Renderer <-> Renderer direct MessagePort with zero-copy ArrayBuffer transfer and ctx.transfer()', async () => {
    const env = createTestEnv();
    const editor1 = env.createWindow();
    const editor2 = env.createWindow();
    const editors = new Map([
      ['doc-1', editor1.id],
      ['doc-2', editor2.id],
    ]);

    const main = env.createMainService({
      resolveTarget: {
        editor: (docId) => editors.get(docId),
      },
    });
    const ipc1 = editor1.createPreloadService();
    const ipc2 = editor2.createPreloadService();

    const receivedFrames = [];
    let peer2Port;

    ipc2.onConnect('canvasFrames', (ctx, port2, fps) => {
      assert.deepEqual(ctx.source, {
        kind: 'renderer',
        webContentsId: editor1.id,
      });
      assert.equal(fps, 120);
      peer2Port = wrapPort(port2);
      peer2Port.on('frame', (_evtCtx, buffer) => {
        receivedFrames.push(Array.from(new Uint8Array(buffer)));
      });
      peer2Port.handle('transform', (reqCtx, inputBuf) => {
        const view = new Uint8Array(inputBuf);
        const out = new Uint8Array(view.length);
        for (let i = 0; i < view.length; i += 1) {
          out[i] = view[i] * 2;
        }
        reqCtx.transfer(out.buffer);
        return out.buffer;
      });
    });

    const rawPort1 = await ipc1
      .to('editor', 'doc-2')
      .connect('canvasFrames', 120);
    const peer1Port = wrapPort(rawPort1);

    // Zero-copy event transfer
    const frameBuf = new Uint8Array([1, 2, 3, 4]).buffer;
    peer1Port.with({ transfer: [frameBuf] }).send('frame', frameBuf);
    assert.equal(frameBuf.byteLength, 0);
    await flushMicrotasks();
    assert.deepEqual(receivedFrames, [[1, 2, 3, 4]]);

    // Zero-copy request + zero-copy reply via ctx.transfer()
    const inputBuf = new Uint8Array([10, 20, 30]).buffer;
    const outputBuf = await peer1Port
      .with({ transfer: [inputBuf] })
      .invoke('transform', inputBuf);
    assert.equal(inputBuf.byteLength, 0);
    assert.deepEqual(Array.from(new Uint8Array(outputBuf)), [20, 40, 60]);

    peer1Port.close();
    peer2Port?.close();
    ipc1.dispose();
    ipc2.dispose();
    main.dispose();
  });

  it('works with Electron MessagePortMain-only EventEmitter API (no addEventListener)', async () => {
    const { port1, port2 } = createElectronStyleMainPortPair();
    assert.equal(typeof port1.addEventListener, 'undefined');

    const client = wrapPort(port1);
    const server = wrapPort(port2);

    const events = [];
    const closeEvents = [];

    server.handle('sum', (_ctx, a, b) => a + b);
    client.on('tick', (_ctx, n) => events.push(n));
    client.onClose((ev) => closeEvents.push(ev));

    assert.equal(await client.invoke('sum', 19, 23), 42);
    server.send('tick', 1);
    server.send('tick', 2);
    await flushMicrotasks();
    assert.deepEqual(events, [1, 2]);

    // Closing raw port2 triggers native 'close' on port1 -> client.onClose({ remote: true })
    port2.close();
    await flushMicrotasks();
    assert.equal(client.closed, true);
    assert.deepEqual(closeEvents, [{ remote: true }]);

    server.close();
  });

  it('supports wrapPort lifecycle: close(reason), IPC_PORT_CLOSED, autoStart: false, missing handler fast-fail, and unserializable replies', async () => {
    const { port1, port2 } = new MessageChannel();
    const serverErrors = [];
    const client = wrapPort(port1, { autoStart: false });
    const server = wrapPort(port2, {
      onError: (err) => serverErrors.push(err),
    });

    try {
      const receivedBeforeStart = [];
      client.on('notice', (_ctx, msg) => receivedBeforeStart.push(msg));
      server.send('notice', 'buffered-1');
      server.send('notice', 'buffered-2');
      await flushMicrotasks();
      assert.deepEqual(receivedBeforeStart, []);

      // Explicit start flushes buffered messages
      client.start();
      await flushMicrotasks();
      assert.deepEqual(receivedBeforeStart, ['buffered-1', 'buffered-2']);

      // Missing handler fails fast with IpcRemoteError (not timeout)
      await assert.rejects(
        () => client.with({ timeout: 5_000 }).invoke('missingMethod'),
        (err) =>
          err instanceof IpcRemoteError &&
          err.remoteCode === IpcErrorCode.ProtocolError,
      );

      // Unserializable reply reports error via onError and rejects caller immediately
      server.handle('badReply', () => () => 'nope');
      await assert.rejects(
        () => client.invoke('badReply'),
        (err) =>
          err instanceof IpcRemoteError &&
          err.remoteCode === IpcErrorCode.SerializationError,
      );
      assert.ok(
        serverErrors.some((e) => e.code === IpcErrorCode.SerializationError),
      );

      // Timeout and AbortSignal on port.invoke
      server.handle('slow', () => new Promise(() => {}));
      await assert.rejects(
        () => client.with({ timeout: 30 }).invoke('slow'),
        (err) =>
          err instanceof IpcTimeoutError && err.code === IpcErrorCode.Timeout,
      );
      const ac = new AbortController();
      const abortedCall = client
        .with({ signal: ac.signal, timeout: 5_000 })
        .invoke('slow');
      ac.abort('stop');
      await assert.rejects(
        () => abortedCall,
        (err) => err instanceof IpcError && err.code === IpcErrorCode.Aborted,
      );

      // close(reason) notifies peer and rejects in-flight + subsequent operations with IPC_PORT_CLOSED
      const peerCloseEvents = [];
      const localCloseEvents = [];
      client.onClose((ev) => peerCloseEvents.push(ev));
      server.onClose((ev) => localCloseEvents.push(ev));

      const inFlight = client.with({ timeout: 5_000 }).invoke('slow');
      await flushMicrotasks();
      server.close('shutdown');

      await assert.rejects(
        () => inFlight,
        (err) =>
          err instanceof IpcError && err.code === IpcErrorCode.PortClosed,
      );
      assert.equal(client.closed, true);
      assert.equal(server.closed, true);
      assert.deepEqual(localCloseEvents, [
        { reason: 'shutdown', remote: false },
      ]);
      assert.deepEqual(peerCloseEvents, [{ reason: 'shutdown', remote: true }]);

      await assert.rejects(
        () => client.invoke('slow'),
        (err) =>
          err instanceof IpcError && err.code === IpcErrorCode.PortClosed,
      );
      assert.throws(
        () => client.send('anything'),
        (err) =>
          err instanceof IpcError && err.code === IpcErrorCode.PortClosed,
      );
    } finally {
      client.close();
      server.close();
    }
  });

  it('closes both ports when onConnect throws and enforces security, target lifecycle, and dispose', async () => {
    const env = createTestEnv();
    const closedCount = { count: 0 };
    const createTrackedChannel = () => {
      const { port1, port2 } = createElectronStyleMainPortPair();
      const origClose1 = port1.close.bind(port1);
      const origClose2 = port2.close.bind(port2);
      port1.close = () => {
        if (!port1.closed) closedCount.count += 1;
        origClose1();
      };
      port2.close = () => {
        if (!port2.closed) closedCount.count += 1;
        origClose2();
      };
      return { port1, port2 };
    };

    const winA = env.createWindow();
    const winB = env.createWindow();
    const seenActions = [];

    const main = env.createMainService({
      authorize: (ctx) => {
        seenActions.push(ctx.action);
        return ctx.channel !== 'deniedPort';
      },
      createMessageChannel: createTrackedChannel,
      resolveTarget: { b: () => winB.id },
    });

    const ipcA = winA.createPreloadService();
    const subframeA = winA.createSubframePreloadService();
    const ipcB = winB.createPreloadService();

    // Main onConnect throws -> both ports closed & caller gets IpcRemoteError
    main.onConnect('rejectMain', () => {
      throw new Error('main-rejected');
    });
    main.onConnect('deniedPort', () => {});
    await assert.rejects(
      () => ipcA.connect('rejectMain'),
      (err) => err instanceof IpcRemoteError && err.message === 'main-rejected',
    );
    assert.equal(closedCount.count, 2);

    // Duplicate onConnect throws HandlerAlreadyRegistered
    assert.throws(
      () => main.onConnect('rejectMain', () => {}),
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.HandlerAlreadyRegistered,
    );

    // Subframe blocked by mainFrameOnly
    await assert.rejects(
      () => subframeA.connect('rejectMain'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );
    await assert.rejects(
      () => subframeA.to('b').connect('any'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );

    // Authorize denies 'connect' and 'route-connect'
    await assert.rejects(
      () => ipcA.connect('deniedPort'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );
    await assert.rejects(
      () => ipcA.to('b').connect('deniedPort'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );
    assert.ok(seenActions.includes('connect'));
    assert.ok(seenActions.includes('route-connect'));

    // Renderer onConnect throws -> ports closed & caller gets IpcRemoteError
    ipcB.onConnect('rejectRenderer', () => {
      throw new Error('renderer-rejected');
    });
    const closedBeforeRendererReject = closedCount.count;
    await assert.rejects(
      () => ipcA.to('b').connect('rejectRenderer'),
      (err) =>
        err instanceof IpcRemoteError && err.message === 'renderer-rejected',
    );
    assert.equal(closedCount.count - closedBeforeRendererReject, 2);

    // Target navigation cancels the handshake and closes both ends
    ipcB.onConnect('hang', () => new Promise(() => {}));
    const closedBeforeNav = closedCount.count;
    const pendingNav = main.to('b').with({ timeout: 5_000 }).connect('hang');
    await flushMicrotasks();
    winB.navigate();
    await assert.rejects(
      () => pendingNav,
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.TargetNotFound &&
        /navigated/i.test(err.message),
    );
    assert.equal(closedCount.count - closedBeforeNav, 2);

    // Service dispose rejects pending connect with IPC_SERVICE_DISPOSED
    const pendingDispose = ipcA
      .to('b')
      .with({ timeout: 5_000 })
      .connect('hang');
    await flushMicrotasks();
    ipcA.dispose();
    await assert.rejects(
      () => pendingDispose,
      (err) =>
        err instanceof IpcError && err.code === IpcErrorCode.ServiceDisposed,
    );

    subframeA.dispose();
    ipcB.dispose();
    main.dispose();
  });

  it('respects allowRendererRouting: false for sys:connect-to while keeping Main outbound connect active', async () => {
    const env = createTestEnv();
    const winA = env.createWindow();
    const winB = env.createWindow();
    const main = env.createMainService({
      allowRendererRouting: false,
      resolveTarget: { b: () => winB.id },
    });
    const ipcA = winA.createPreloadService();
    const ipcB = winB.createPreloadService();

    assert.equal(
      env.hasMainHandler('@sovea/ipc:default:sys:connect-to'),
      false,
    );

    ipcB.onConnect('directOnly', (_ctx, port2) => {
      const p = wrapPort(port2);
      p.handle('ok', () => true);
    });

    // Renderer -> Renderer connect is disabled
    await assert.rejects(
      () => ipcA.to('b').connect('directOnly'),
      (err) => err instanceof IpcError,
    );

    // Main -> Renderer connect still works
    const raw = await main.to('b').connect('directOnly');
    const port = wrapPort(raw);
    assert.equal(await port.invoke('ok'), true);

    port.close();
    ipcA.dispose();
    ipcB.dispose();
    main.dispose();
  });
});
