import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import {
  IpcError,
  IpcErrorCode,
  IpcRemoteError,
  IpcTimeoutError,
} from '@sovea/electron-ipc-service';
import { createTestEnv } from '@sovea/electron-ipc-service/testing';

const require = createRequire(import.meta.url);

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('@sovea/electron-ipc-service vNext unit suite', () => {
  it('loads all entrypoints from CommonJS cleanly', () => {
    const rootCjs = require('@sovea/electron-ipc-service');
    const mainCjs = require('@sovea/electron-ipc-service/main');
    const preloadCjs = require('@sovea/electron-ipc-service/preload');
    const testingCjs = require('@sovea/electron-ipc-service/testing');

    assert.equal(rootCjs.IpcErrorCode.ServiceDisposed, 'IPC_SERVICE_DISPOSED');
    assert.equal(typeof mainCjs.createService, 'function');
    assert.equal(typeof preloadCjs.createService, 'function');
    assert.equal(typeof testingCjs.createTestEnv, 'function');
  });

  it('registers zero internal routing channels for a simple Renderer -> Main service', async () => {
    const env = createTestEnv();
    const main = env.createMainService();
    const win = env.createWindow();
    const preload = win.createPreloadService();

    assert.equal(env.hasMainHandler('@sovea/ipc:default:sys:invoke-to'), false);
    assert.equal(env.mainListenerCount('@sovea/ipc:default:sys:send-to'), 0);
    assert.equal(env.mainListenerCount('@sovea/ipc:default:sys:reply-to'), 0);
    assert.equal(env.mainListenerCount('@sovea/ipc:default:sys:broadcast'), 0);

    const events = [];
    main.handle('ping', (ctx, msg) => {
      assert.equal(ctx.kind, 'request');
      assert.equal(ctx.channel, 'ping');
      assert.deepEqual(ctx.source, {
        kind: 'renderer',
        webContentsId: win.id,
      });
      return `pong:${msg}`;
    });
    main.handle('version', () => '1.0.0');
    const unsub = main.on('ping', (ctx, msg) => {
      events.push({ channel: ctx.channel, msg, source: ctx.source });
    });

    assert.equal(await preload.invoke('ping', 'hi'), 'pong:hi');
    assert.equal(await preload.invoke('version'), '1.0.0');
    preload.send('ping', 'event-payload');
    await flushMicrotasks();

    assert.deepEqual(events, [
      {
        channel: 'ping',
        msg: 'event-payload',
        source: { kind: 'renderer', webContentsId: win.id },
      },
    ]);

    unsub();
    preload.send('ping', 'ignored');
    await flushMicrotasks();
    assert.equal(events.length, 1);

    main.dispose();
    preload.dispose();
  });

  it('supports Main -> Renderer direct invoke, send, and scoped/global broadcasts', async () => {
    const env = createTestEnv();
    const settingsWin = env.createWindow();
    const editor1 = env.createWindow();
    const editor2 = env.createWindow();
    const editors = new Map([
      ['doc-1', editor1.id],
      ['doc-2', editor2.id],
    ]);

    const main = env.createMainService({
      resolveScope: {
        all: () => [settingsWin.id, editor1.id, editor2.id],
        focused: () => [editor1.id],
        project: (projectId) =>
          projectId === 'p1' ? [editor1.id, editor2.id] : [],
      },
      resolveTarget: {
        editor: (docId) => editors.get(docId),
        settings: () => settingsWin.id,
      },
    });

    const settingsIpc = settingsWin.createPreloadService();
    const editor1Ipc = editor1.createPreloadService();
    const editor2Ipc = editor2.createPreloadService();

    const received = { editor1: [], editor2: [], settings: [] };

    settingsIpc.handle('readSettings', (ctx) => {
      assert.deepEqual(ctx.source, { kind: 'main' });
      return { theme: 'dark' };
    });
    settingsIpc.on('themeChanged', (ctx, theme) => {
      received.settings.push({
        delivery: ctx.delivery,
        source: ctx.source,
        theme,
      });
    });
    editor1Ipc.on('themeChanged', (ctx, theme) => {
      received.editor1.push({
        delivery: ctx.delivery,
        source: ctx.source,
        theme,
      });
    });
    editor2Ipc.on('themeChanged', (ctx, theme) => {
      received.editor2.push({
        delivery: ctx.delivery,
        source: ctx.source,
        theme,
      });
    });

    const res = await main.to('settings').invoke('readSettings');
    assert.deepEqual(res, { theme: 'dark' });

    // Direct Main -> Renderer send
    main.to('settings').send('themeChanged', 'direct-theme');
    // Main global broadcast reaches ALL windows (unlike renderer broadcast which excludes sender)
    main.broadcast('themeChanged', 'all-theme');
    // Main scoped broadcasts (valued & void)
    main.scope('project', 'p1').broadcast('themeChanged', 'project-theme');
    main.scope('focused').broadcast('themeChanged', 'focused-theme');
    await flushMicrotasks();

    assert.deepEqual(received.settings, [
      {
        delivery: { kind: 'direct' },
        source: { kind: 'main' },
        theme: 'direct-theme',
      },
      {
        delivery: { kind: 'broadcast', scope: { name: 'all' } },
        source: { kind: 'main' },
        theme: 'all-theme',
      },
    ]);
    assert.deepEqual(received.editor1, [
      {
        delivery: { kind: 'broadcast', scope: { name: 'all' } },
        source: { kind: 'main' },
        theme: 'all-theme',
      },
      {
        delivery: {
          kind: 'broadcast',
          scope: { name: 'project', value: 'p1' },
        },
        source: { kind: 'main' },
        theme: 'project-theme',
      },
      {
        delivery: { kind: 'broadcast', scope: { name: 'focused' } },
        source: { kind: 'main' },
        theme: 'focused-theme',
      },
    ]);
    assert.deepEqual(received.editor2, [
      {
        delivery: { kind: 'broadcast', scope: { name: 'all' } },
        source: { kind: 'main' },
        theme: 'all-theme',
      },
      {
        delivery: {
          kind: 'broadcast',
          scope: { name: 'project', value: 'p1' },
        },
        source: { kind: 'main' },
        theme: 'project-theme',
      },
    ]);

    main.dispose();
    settingsIpc.dispose();
    editor1Ipc.dispose();
    editor2Ipc.dispose();
  });

  it('supports keyed same-role peer routing and renderer broadcasts excluding sender', async () => {
    const env = createTestEnv();
    const editor1 = env.createWindow();
    const editor2 = env.createWindow();
    const editors = new Map([
      ['doc-1', editor1.id],
      ['doc-2', editor2.id],
    ]);

    const scopeEventsSeen = [];
    const main = env.createMainService({
      resolveScope: {
        all: (ctx) => {
          scopeEventsSeen.push(Boolean(ctx.event));
          return [editor1.id, editor2.id, editor2.id];
        },
      },
      resolveTarget: {
        editor: (docId) => editors.get(docId),
      },
    });

    const e1 = editor1.createPreloadService();
    const e2 = editor2.createPreloadService();

    e2.handle('getSelection', (ctx) => {
      assert.deepEqual(ctx.source, {
        kind: 'renderer',
        webContentsId: editor1.id,
      });
      return 'selected-text';
    });

    const e1Events = [];
    const e2Events = [];
    e1.on('notice', (ctx, text) => e1Events.push({ ctx, text }));
    e2.on('notice', (ctx, text) => e2Events.push({ ctx, text }));

    assert.equal(
      await e1.to('editor', 'doc-2').invoke('getSelection'),
      'selected-text',
    );

    e1.broadcast('notice', 'hello-peers');
    await flushMicrotasks();

    assert.equal(e1Events.length, 0);
    assert.equal(e2Events.length, 1);
    assert.equal(e2Events[0].text, 'hello-peers');
    assert.deepEqual(e2Events[0].ctx.source, {
      kind: 'renderer',
      webContentsId: editor1.id,
    });
    assert.deepEqual(e2Events[0].ctx.delivery, {
      kind: 'broadcast',
      scope: { name: 'all' },
    });
    assert.deepEqual(scopeEventsSeen, [true]);

    main.dispose();
    e1.dispose();
    e2.dispose();
  });

  it('enforces mainFrameOnly by default and respects authorize hook', async () => {
    const env = createTestEnv();
    const errors = [];
    const authLog = [];

    const main = env.createMainService({
      authorize: (ctx) => {
        authLog.push({
          action: ctx.action,
          channel: ctx.channel,
          scope: ctx.scope,
          target: ctx.target,
        });
        return ctx.channel !== 'secret';
      },
      onError: (err) => {
        errors.push(err);
      },
      resolveScope: { all: () => [win1.id, win2.id] },
      resolveTarget: { peer: () => win2.id },
    });

    const win1 = env.createWindow();
    const win2 = env.createWindow();
    const mainFrameIpc = win1.createPreloadService();
    const subframeIpc = win1.createSubframePreloadService();
    const peerIpc = win2.createPreloadService();

    main.handle('ping', () => 'ok');
    main.handle('secret', () => 'top-secret');
    peerIpc.handle('peerPing', () => 'peer-ok');

    // Subframe invoke rejected with IPC_FORBIDDEN
    await assert.rejects(
      () => subframeIpc.invoke('ping'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );

    // Subframe routed invoke rejected with IPC_FORBIDDEN
    await assert.rejects(
      () => subframeIpc.to('peer').invoke('peerPing'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );

    // Subframe broadcast rejected and reported via onError
    subframeIpc.broadcast('ping');
    await flushMicrotasks();
    assert.ok(errors.some((e) => e.code === IpcErrorCode.Forbidden));

    // Authorized main frame succeeds; denied channel fails with IPC_FORBIDDEN
    assert.equal(await mainFrameIpc.invoke('ping'), 'ok');
    await assert.rejects(
      () => mainFrameIpc.invoke('secret'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.Forbidden,
    );
    assert.equal(await mainFrameIpc.to('peer').invoke('peerPing'), 'peer-ok');
    assert.ok(
      authLog.some(
        (entry) =>
          entry.action === 'route-request' &&
          entry.channel === 'peerPing' &&
          entry.target?.role === 'peer',
      ),
    );

    // Opt-out mainFrameOnly: false allows subframe
    main.dispose();
    const permissiveMain = env.createMainService({ mainFrameOnly: false });
    permissiveMain.handle('ping', () => 'subframe-ok');
    assert.equal(await subframeIpc.invoke('ping'), 'subframe-ok');

    permissiveMain.dispose();
    mainFrameIpc.dispose();
    subframeIpc.dispose();
    peerIpc.dispose();
  });

  it('respects allowRendererRouting: false and allowRendererBroadcast: false while keeping Main outbound active', async () => {
    const env = createTestEnv();
    const win1 = env.createWindow();
    const win2 = env.createWindow();

    const main = env.createMainService({
      allowRendererBroadcast: false,
      allowRendererRouting: false,
      resolveScope: { all: () => [win1.id, win2.id] },
      resolveTarget: { peer: () => win2.id },
    });

    assert.equal(env.hasMainHandler('@sovea/ipc:default:sys:invoke-to'), false);
    assert.equal(env.mainListenerCount('@sovea/ipc:default:sys:send-to'), 0);
    assert.equal(env.mainListenerCount('@sovea/ipc:default:sys:broadcast'), 0);

    const p1 = win1.createPreloadService();
    const p2 = win2.createPreloadService();
    p2.handle('peerPing', () => 'main-can-call');
    const broadcasts = [];
    p2.on('alert', (_ctx, msg) => broadcasts.push(msg));

    // Main can still invoke and broadcast!
    assert.equal(await main.to('peer').invoke('peerPing'), 'main-can-call');
    main.broadcast('alert', 'from-main');
    await flushMicrotasks();
    assert.deepEqual(broadcasts, ['from-main']);

    // Renderer cannot invokeTo because sys:invoke-to is not registered
    await assert.rejects(
      () => p1.to('peer').invoke('peerPing'),
      (err) =>
        err instanceof IpcError && err.code === IpcErrorCode.ProtocolError,
    );

    main.dispose();
    p1.dispose();
    p2.dispose();
  });

  it('supports .with({ timeout, signal }) for timeout and AbortSignal cancellation', async () => {
    const env = createTestEnv();
    const main = env.createMainService({
      resolveTarget: { sub: () => subWin.id },
    });
    const mainWin = env.createWindow();
    const subWin = env.createWindow();
    const pMain = mainWin.createPreloadService();
    const pSub = subWin.createPreloadService();

    main.handle('slow', () => new Promise(() => {}));
    pSub.handle('slowSub', () => new Promise(() => {}));

    // Local timeout
    await assert.rejects(
      () => pMain.with({ timeout: 30 }).invoke('slow'),
      (err) =>
        err instanceof IpcTimeoutError && err.code === IpcErrorCode.Timeout,
    );

    // Pre-aborted signal
    const preAborted = new AbortController();
    preAborted.abort('already-cancelled');
    await assert.rejects(
      () => pMain.with({ signal: preAborted.signal }).invoke('slow'),
      (err) => err instanceof IpcError && err.code === IpcErrorCode.Aborted,
    );

    // Mid-flight abort on Main -> Renderer
    const ac1 = new AbortController();
    const pendingMain = main
      .to('sub')
      .with({ signal: ac1.signal, timeout: 5_000 })
      .invoke('slowSub');
    setTimeout(() => ac1.abort('stop-main'), 20);
    await assert.rejects(
      () => pendingMain,
      (err) => err instanceof IpcError && err.code === IpcErrorCode.Aborted,
    );

    // Mid-flight abort on Renderer -> Renderer
    const ac2 = new AbortController();
    const pendingR2R = pMain
      .with({ signal: ac2.signal })
      .to('sub')
      .invoke('slowSub');
    setTimeout(() => ac2.abort('stop-r2r'), 20);
    await assert.rejects(
      () => pendingR2R,
      (err) => err instanceof IpcError && err.code === IpcErrorCode.Aborted,
    );

    main.dispose();
    pMain.dispose();
    pSub.dispose();
  });

  it('rejects pending requests immediately on target navigation, crash, and destroy, while ignoring same-document navigation', async () => {
    const env = createTestEnv();
    const subWin = env.createWindow();
    const main = env.createMainService({
      resolveTarget: { sub: () => subWin.id },
    });
    const pSub = subWin.createPreloadService();

    let resolveDeferred;
    pSub.handle(
      'deferred',
      () =>
        new Promise((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    // 1. Same-document and subframe navigations must NOT cancel pending request
    const p1 = main.to('sub').with({ timeout: 2_000 }).invoke('deferred');
    await flushMicrotasks();
    subWin.navigate('app://window/1#section', { isSameDocument: true });
    subWin.navigate('https://iframe.example', { isMainFrame: false });
    resolveDeferred('survived');
    assert.equal(await p1, 'survived');

    // 2. Main-frame full navigation rejects immediately
    const p2 = main.to('sub').with({ timeout: 5_000 }).invoke('deferred');
    await flushMicrotasks();
    subWin.navigate('app://window/reloaded');
    await assert.rejects(
      () => p2,
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.TargetNotFound &&
        /navigated/i.test(err.message),
    );

    // 3. Render-process-gone (crash) rejects immediately
    const p3 = main.to('sub').with({ timeout: 5_000 }).invoke('deferred');
    await flushMicrotasks();
    subWin.crash();
    await assert.rejects(
      () => p3,
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.TargetNotFound &&
        /exited/i.test(err.message),
    );

    // 4. Destroy rejects immediately
    const p4 = main.to('sub').with({ timeout: 5_000 }).invoke('deferred');
    await flushMicrotasks();
    subWin.destroy();
    await assert.rejects(
      () => p4,
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.TargetNotFound &&
        /destroyed/i.test(err.message),
    );

    main.dispose();
    pSub.dispose();
  });

  it('rejects forged replies, handles unserializable responses, and cleans up on dispose', async () => {
    const env = createTestEnv();
    const errors = [];
    const winA = env.createWindow();
    const winB = env.createWindow();
    const winEvil = env.createWindow();

    const main = env.createMainService({
      onError: (err) => errors.push(err),
      resolveTarget: { b: () => winB.id },
    });
    const ipcA = winA.createPreloadService();
    const ipcB = winB.createPreloadService();

    // Capture requestId from wire on winB
    let capturedRequestId;
    winB.ipcRenderer.on(
      '@sovea/ipc:default:renderer:req:hold',
      (_event, _data, metadata) => {
        capturedRequestId = metadata?.requestId;
      },
    );
    ipcB.handle('hold', () => new Promise(() => {}));
    ipcB.handle('badReturn', () => () => 'not-cloneable');

    // Unserializable response rejects immediately with IPC_SERIALIZATION_ERROR
    await assert.rejects(
      () => ipcA.to('b').invoke('badReturn'),
      (err) =>
        err instanceof IpcRemoteError &&
        err.remoteCode === IpcErrorCode.SerializationError,
    );

    // Forged reply from winEvil is rejected and reported
    const pending = ipcA.to('b').with({ timeout: 80 }).invoke('hold');
    await flushMicrotasks();
    assert.ok(capturedRequestId);
    winEvil.ipcRenderer.send('@sovea/ipc:default:sys:reply-to', {
      requestId: capturedRequestId,
      response: { ok: true, value: 'forged' },
      version: 2,
    });
    await flushMicrotasks();
    assert.ok(
      errors.some((e) => /reply sender does not match/i.test(e.message)),
    );
    await assert.rejects(
      () => pending,
      (err) =>
        (err instanceof IpcError && err.code === IpcErrorCode.Timeout) ||
        (err instanceof IpcRemoteError &&
          err.remoteCode === IpcErrorCode.Timeout),
    );

    // Duplicate handler on same renderer throws, but separate env/renderer is isolated
    const competing = winB.createPreloadService();
    assert.throws(
      () => competing.handle('hold', () => 'dup'),
      (err) =>
        err instanceof IpcError &&
        err.code === IpcErrorCode.HandlerAlreadyRegistered,
    );
    competing.dispose();

    // Dispose cleans up handlers & rejects pending requests with IPC_SERVICE_DISPOSED
    const pendingBeforeDispose = ipcA
      .to('b')
      .with({ timeout: 5_000 })
      .invoke('hold');
    await flushMicrotasks();
    ipcA.dispose();
    await assert.rejects(
      () => pendingBeforeDispose,
      (err) =>
        err instanceof IpcError && err.code === IpcErrorCode.ServiceDisposed,
    );

    ipcB.dispose();
    assert.equal(winB.listenerCount('@sovea/ipc:default:renderer:req:hold'), 1); // only our wire spy remains
    main.dispose();
    assert.equal(env.hasMainHandler('@sovea/ipc:default:sys:invoke-to'), false);
  });
});
