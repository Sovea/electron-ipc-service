import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IpcErrorCode, wrapPort } from '@sovea/electron-ipc-service';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';

const tick = () => new Promise((resolve) => setImmediate(resolve));
function setup(t, options = {}) {
  const env = createTestEnv(),
    a = env.createWindow(),
    b = env.createWindow();
  const main = env.createMainService({
    resolveTarget: { peer: () => b.id },
    ...options,
  });
  const source = a.createPreloadService(),
    target = b.createPreloadService();
  t.after(() => {
    source.dispose();
    target.dispose();
    main.dispose();
  });
  return { env, a, b, source, target, main };
}

for (const end of ['dispose', 'navigate', 'unregister']) {
  test('authorization cannot outlive ' + end, async (t) => {
    const gate = Promise.withResolvers();
    const { main, source, a } = setup(t, { authorize: () => gate.promise });
    let ran = false;
    const off = main.handle('load', () => {
      ran = true;
    });
    const request = source.invoke('load');
    if (end === 'dispose') main.dispose();
    if (end === 'navigate') a.navigate();
    if (end === 'unregister') {
      off();
      main.handle('load', () => 42);
    }
    gate.resolve(true);
    await assert.rejects(request);
    assert.equal(ran, false);
  });
}
test('once handlers survive denied attempts and admit only one concurrent request', async (t) => {
  let allowed = false;
  const { main, source } = setup(t, {
    authorize: async () => allowed,
    onError: () => {},
  });
  let events = 0,
    calls = 0,
    connects = 0;
  main.handleOnce('init', () => ++calls);
  main.once('ready', () => ++events);
  main.onConnectOnce('stream', (_, port) => {
    connects++;
    port.close();
  });
  source.send('ready');
  await assert.rejects(source.invoke('init'));
  await assert.rejects(source.connect('stream'));
  allowed = true;
  source.send('ready');
  source.send('ready');
  const results = await Promise.allSettled([
    source.invoke('init'),
    source.invoke('init'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const port = await source.connect('stream');
  port.close();
  assert.deepEqual([calls, events, connects], [1, 1, 1]);
});
for (const route of [
  'direct',
  'main',
  'routed',
  'port',
  'direct-connect',
  'routed-connect',
]) {
  test(
    'cancellation reaches ' + route + ' handlers with no timeout',
    { timeout: 2000 },
    async (t) => {
      const { main, source, target } = setup(t);
      const controller = new AbortController();
      const started = Promise.withResolvers();
      const receiver = route.startsWith('direct') ? main : target;
      let client =
        route === 'main'
          ? main.to('peer')
          : route.startsWith('routed')
            ? source.to('peer')
            : source;
      const handle = (ctx) => {
        started.resolve(ctx.signal);
        return new Promise(() => {});
      };
      if (route === 'port') {
        const { port1, port2 } = new MessageChannel();
        const server = wrapPort(port1);
        client = wrapPort(port2);
        const link = client;
        t.after(() => {
          link.close();
          server.close();
        });
        server.handle('wait', handle);
      } else if (route.endsWith('connect')) receiver.onConnect('wait', handle);
      else receiver.handle('wait', handle);
      const op = client.with({ timeout: 0, signal: controller.signal });
      const pending = route.endsWith('connect')
        ? op.connect('wait')
        : op.invoke('wait');
      const signal = await started.promise;
      controller.abort();
      await assert.rejects(pending, { code: IpcErrorCode.Aborted });
      assert.ok(signal);
      if (!signal.aborted)
        await new Promise((resolve) =>
          signal.addEventListener('abort', resolve, { once: true }),
        );
      await tick();
      assert.equal(main.pendingRequests.size, 0);
    },
  );
}
test('source destruction cancels forwarding even with a disabled timeout', async (t) => {
  const { main, source, target, a } = setup(t);
  const started = Promise.withResolvers();
  target.handle('wait', (ctx) => {
    started.resolve(ctx.signal);
    return new Promise(() => {});
  });
  const pending = source.to('peer').with({ timeout: 0 }).invoke('wait');
  const signal = await started.promise;
  a.destroy();
  await assert.rejects(pending);
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(main.pendingRequests.size, 0);
});
