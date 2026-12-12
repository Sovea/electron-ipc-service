import type { DriverError } from '../app/src/schema';
import { expect, test } from '../fixtures/electron';
import { control, getEvents, localControl } from '../support/driver';

test('establishes Preload <-> Main MessagePort with bidirectional RPC, early events, and binary ArrayBuffer', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');

  const result = await localControl<{
    echo: string;
    sum: number;
    tokens: string[];
  }>(main, 'port-main-roundtrip', 'e2e-session');

  expect(result).toEqual({
    echo: 'e2e-session:client:hi',
    sum: 100,
    tokens: ['init:e2e-session', 'pong:7'],
  });
});

test('establishes Main -> Renderer MessagePort using MessagePortMain + wrapPort', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');

  const result = await control<{
    ackLen: number;
    doubled: number[];
  }>(main, 'connect-renderer-peer-stream', 'from-main');

  expect(result).toEqual({
    ackLen: 3,
    doubled: [8, 16, 24],
  });

  await expect
    .poll(async () =>
      (await getEvents(sub)).some(
        (event) =>
          event.kind === 'handle' &&
          event.channel === 'peerStream' &&
          event.data === 'from-main' &&
          event.sourceKind === 'main',
      ),
    )
    .toBe(true);
});

test('establishes Renderer <-> Renderer direct MessagePort with zero-copy ArrayBuffer transfer and ctx.transfer()', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');

  const state = await control<{ windowIds: Record<string, number> }>(
    main,
    'state',
  );

  const result = await localControl<{
    ackLen: number;
    doubled: number[];
    frameNeutered: boolean;
    inputNeutered: boolean;
  }>(main, 'port-peer-roundtrip', 'direct-peer');

  expect(result).toEqual({
    ackLen: 5,
    doubled: [10, 20, 30],
    frameNeutered: true,
    inputNeutered: true,
  });

  await expect
    .poll(async () =>
      (await getEvents(sub)).some(
        (event) =>
          event.kind === 'handle' &&
          event.channel === 'peerStream' &&
          event.data === 'direct-peer' &&
          event.sourceKind === 'renderer' &&
          event.sourceId === state.windowIds.main,
      ),
    )
    .toBe(true);
});

test('propagates onConnect errors from Main and Renderer and rejects pending connect on target reload', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');

  const mainErr = await localControl<DriverError>(
    main,
    'port-main-reject',
    'main-port-denied',
  );
  expect(mainErr).toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    message: 'main-port-denied',
  });

  const peerErr = await localControl<DriverError>(
    main,
    'port-peer-reject',
    'peer-port-denied',
  );
  expect(peerErr).toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    message: 'peer-port-denied',
  });

  const pendingReload = control<DriverError>(
    main,
    'connect-renderer-hang-error',
    5_000,
  );
  await expect
    .poll(async () =>
      (await getEvents(sub)).some(
        (event) => event.kind === 'handle' && event.channel === 'hangPort',
      ),
    )
    .toBe(true);

  // Let navigation finish before teardown while checking rejection independently.
  await Promise.all([
    sub.waitForEvent('load'),
    control(main, 'reload-window', 'sub'),
    expect(pendingReload).resolves.toMatchObject({
      code: 'IPC_TARGET_NOT_FOUND',
    }),
  ]);
});
