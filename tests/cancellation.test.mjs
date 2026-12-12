import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IpcErrorCode, wrapPort } from '@sovea/electron-ipc-service';
import { createService } from '@sovea/electron-ipc-service/preload';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';

const prefix = '@sovea/ipc:default:';

test('cancellation belongs to one window and frame, even with equal request IDs', async (t) => {
  const env = createTestEnv();
  const a = env.createWindow();
  const b = env.createWindow();
  const main = env.createMainService({ mainFrameOnly: false });
  t.after(() => main.dispose());
  const signals = [];
  const done = Promise.withResolvers();
  main.handle('work', ({ signal }) => {
    signals.push(signal);
    return done.promise;
  });
  const id = { version: 2, requestId: 'shared' };
  const request = { ...id, args: [], timeout: 0 };
  const pending = [a.ipcRenderer, a.subframeIpcRenderer, b.ipcRenderer].map(
    (ipc) => ipc.invoke(`${prefix}main:req:work`, request),
  );
  await setImmediate();
  assert.equal(signals.length, 3);
  b.ipcRenderer.send(`${prefix}main:cancel`, { ...id, version: 0 });
  a.subframeIpcRenderer.send(`${prefix}main:cancel`, id);
  await setImmediate();
  assert.deepEqual(
    signals.map((signal) => signal.aborted),
    [false, true, false],
  );
  done.resolve(7);
  const results = await Promise.all(pending);
  assert.deepEqual(
    results.map((r) => (r.ok ? r.value : r.error.code)),
    [7, IpcErrorCode.Aborted, 7],
  );
  assert.equal(env.mainListenerCount(`${prefix}main:cancel`), 0);
});

test(
  'timeout covers authorization and preserves an unclaimed one-shot handler',
  { timeout: 2000 },
  async (t) => {
    const env = createTestEnv();
    const win = env.createWindow();
    const first = Promise.withResolvers();
    let auth;
    const main = env.createMainService({
      authorize: ({ signal }) => {
        if (auth) return true;
        auth = signal;
        return first.promise;
      },
    });
    const client = win.createPreloadService();
    t.after(() => {
      client.dispose();
      main.dispose();
    });
    let calls = 0;
    main.handleOnce('work', () => ++calls);
    await assert.rejects(client.with({ timeout: 20 }).invoke('work'), {
      code: IpcErrorCode.Timeout,
    });
    await setImmediate();
    assert.equal(auth.aborted, true);
    assert.equal(env.mainListenerCount(`${prefix}main:cancel`), 0);
    assert.equal(await client.invoke('work'), 1);
    first.resolve(true);
    await setImmediate();
    assert.equal(calls, 1);
  },
);

test('renderer once handlers survive invalid deliveries', async (t) => {
  const env = createTestEnv();
  const win = env.createWindow();
  const main = env.createMainService();
  const errors = [];
  const receiver = win.createPreloadService({
    onError: (err) => errors.push(err.code),
  });
  t.after(() => {
    receiver.dispose();
    main.dispose();
  });
  let calls = 0;
  receiver.handleOnce('echo', () => ++calls);
  receiver.once('log', () => ++calls);
  receiver.onConnectOnce('open', (_ctx, port) => {
    calls++;
    port.close();
  });
  for (const channel of ['req:echo', 'evt:log', 'port:open']) {
    win.webContents.send(`${prefix}renderer:${channel}`, null);
  }
  await setImmediate();
  assert.deepEqual(errors, Array(3).fill(IpcErrorCode.ProtocolError));
  const target = main.to({ webContentsId: win.id }).with({ timeout: 500 });
  assert.equal(await target.invoke('echo'), 1);
  target.send('log');
  const port = await target.connect('open');
  port.close();
  assert.equal(calls, 3);
});

for (const order of ['port-first', 'reply-first']) {
  test(`a cancelled handshake closes only unclaimed ports (${order})`, async (t) => {
    const ipcRenderer = new EventEmitter();
    const response = Promise.withResolvers();
    let request;
    ipcRenderer.invoke = (_channel, payload) => {
      request = payload;
      return response.promise;
    };
    ipcRenderer.send = () => {};
    const service = createService({ ipcRenderer });
    t.after(() => service.dispose());
    const controller = new AbortController();
    const call = service
      .with({ timeout: 0, signal: controller.signal })
      .connect('stream');
    let closed = 0;
    const deliver = () =>
      ipcRenderer.emit(
        `${prefix}sys:port-accept`,
        {
          ports: [
            {
              close: () => {
                closed++;
              },
            },
          ],
        },
        { version: 2, connectionId: request.connectionId },
      );
    const accept = () => response.resolve({ ok: true, value: true });
    if (order === 'port-first') {
      deliver();
      deliver();
      assert.equal(closed, 1);
    } else accept();
    await setImmediate();
    controller.abort();
    await assert.rejects(call, { code: IpcErrorCode.Aborted });
    if (order === 'port-first') accept();
    else {
      deliver();
      deliver();
    }
    assert.equal(closed, 2);
    assert.equal(service.pendingPortAccepts.size, 0);
    assert.equal(service.pendingRequests.size, 0);
  });
}

test(
  'closing a wrapped port aborts a remote handler even with no deadline',
  { timeout: 2000 },
  async (t) => {
    const { port1, port2 } = new MessageChannel();
    const client = wrapPort(port1);
    const server = wrapPort(port2);
    t.after(() => {
      client.close();
      server.close();
    });
    const started = Promise.withResolvers();
    const stopped = Promise.withResolvers();
    server.handle('wait', ({ signal }) => {
      signal.addEventListener('abort', () => stopped.resolve(), { once: true });
      started.resolve();
      return new Promise(() => {});
    });
    const call = client.with({ timeout: 0 }).invoke('wait');
    await started.promise;
    client.close();
    await assert.rejects(call, { code: IpcErrorCode.PortClosed });
    await stopped.promise;
  },
);

test(
  'a renderer shares its cancel listener only while handling calls',
  { timeout: 2000 },
  async (t) => {
    const env = createTestEnv();
    const win = env.createWindow();
    const main = env.createMainService();
    const receiver = win.createPreloadService();
    const other = win.createPreloadService();
    t.after(() => {
      receiver.dispose();
      other.dispose();
      main.dispose();
    });
    const count = () => win.listenerCount(`${prefix}renderer:cancel`);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const off = receiver.handle('hold', ({ signal }) => {
      started.resolve(signal);
      return release.promise;
    });
    receiver.onConnectOnce('open', (_ctx, port) => port.close());
    assert.throws(() => other.handle('hold', () => {}), {
      code: IpcErrorCode.HandlerAlreadyRegistered,
    });
    assert.equal(count(), 0);
    const target = main.to({ webContentsId: win.id });
    const controller = new AbortController();
    const call = target
      .with({ timeout: 0, signal: controller.signal })
      .invoke('hold');
    const signal = await started.promise;
    assert.equal(count(), 1);
    off();
    const port = await target.connect('open');
    port.close();
    assert.equal(count(), 1);
    controller.abort();
    await assert.rejects(call, { code: IpcErrorCode.Aborted });
    await setImmediate();
    assert.equal(signal.aborted, true);
    assert.equal(count(), 0);
    release.resolve();
  },
);
