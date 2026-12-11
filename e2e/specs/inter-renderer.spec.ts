import { expect, test } from '../fixtures/electron';
import {
  clearEvents,
  control,
  getEvents,
  invokeTo,
  invokeToError,
  localControl,
  sendTo,
} from '../support/driver';

test('role/key, webContentsId and common channels route correctly', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  const state = await control<{ windowIds: Record<string, number> }>(
    main,
    'state',
  );

  await expect(
    invokeTo(main, 'duplicate', {
      data: [3],
      target: { key: electronHarness.workspaceId, role: 'sub' },
    }),
  ).resolves.toBe(6);
  await expect(
    invokeTo(main, 'duplicate', {
      data: [true],
      target: { key: electronHarness.workspaceId, role: 'other' },
    }),
  ).resolves.toBe(false);
  await expect(
    invokeTo(main, 'common', {
      data: ['value'],
      target: { key: electronHarness.workspaceId, role: 'sub' },
    }),
  ).resolves.toBe('sub:value');
  await expect(
    invokeTo(main, 'subOnly', {
      data: [true],
      target: { webContentsId: state.windowIds.sub },
    }),
  ).resolves.toBe(false);
  await expect(
    invokeToError(main, 'throwRenderer', {
      data: ['renderer-boom'],
      target: { key: electronHarness.workspaceId, role: 'sub' },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    message: 'renderer-boom',
    name: 'IpcRemoteError',
    remoteCode: 'IPC_REMOTE_ERROR',
  });

  const subEvents = await getEvents(sub);
  expect(
    subEvents.some((event) => event.sourceId === state.windowIds.main),
  ).toBe(true);
});

test('main invokes and sends to target-specific and common renderer channels', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  await clearEvents(sub);

  await expect(
    control(main, 'invoke-renderer', {
      channel: 'subOnly',
      options: {
        data: [true],
        target: { key: electronHarness.workspaceId, role: 'sub' },
      },
    }),
  ).resolves.toBe(false);
  await expect(
    control(main, 'invoke-renderer', {
      channel: 'common',
      options: {
        data: ['from-main'],
        target: { key: electronHarness.workspaceId, role: 'sub' },
      },
    }),
  ).resolves.toBe('sub:from-main');
  await control(main, 'send-renderer', {
    channel: 'receiveMessage',
    options: {
      data: ['event-from-main'],
      target: { key: electronHarness.workspaceId, role: 'sub' },
    },
  });

  await expect
    .poll(() => getEvents(sub))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          channel: 'subOnly',
          data: true,
          kind: 'handle',
          sourceKind: 'main',
        }),
        expect.objectContaining({
          channel: 'common',
          data: 'from-main',
          kind: 'handle',
          sourceKind: 'main',
        }),
        expect.objectContaining({
          channel: 'receiveMessage',
          data: 'event-from-main',
          kind: 'receive',
          sourceKind: 'main',
        }),
      ]),
    );

  await expect(
    control(main, 'invoke-renderer-error', {
      channel: 'throwRenderer',
      options: {
        data: ['main-renderer-boom'],
        target: { key: electronHarness.workspaceId, role: 'sub' },
      },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    message: 'main-renderer-boom',
    name: 'IpcRemoteError',
    remoteCode: 'IPC_REMOTE_ERROR',
  });
  await expect(
    control(main, 'invoke-renderer-error', {
      channel: 'duplicate',
      options: {
        data: [1],
        target: { key: 'missing-workspace', role: 'sub' },
      },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_TARGET_NOT_FOUND',
    name: 'IpcError',
  });
});

test('send preserves payload and source metadata', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  const state = await control<{ windowIds: Record<string, number> }>(
    main,
    'state',
  );
  await clearEvents(sub);

  await sendTo(main, 'receiveMessage', {
    data: ['message'],
    target: { key: electronHarness.workspaceId, role: 'sub' },
  });
  await sendTo(main, 'receiveMessage', {
    data: ['message-by-id'],
    target: { webContentsId: state.windowIds.sub },
  });
  await sendTo(main, 'receiveOnceMessage', {
    data: ['first'],
    target: { key: electronHarness.workspaceId, role: 'sub' },
  });
  await sendTo(main, 'receiveOnceMessage', {
    data: ['ignored'],
    target: { key: electronHarness.workspaceId, role: 'sub' },
  });
  await sendTo(main, 'unsubscribedMessage', {
    data: ['ignored'],
    target: { key: electronHarness.workspaceId, role: 'sub' },
  });

  await expect
    .poll(() => getEvents(sub))
    .toEqual(
      expect.arrayContaining([
        {
          channel: 'receiveMessage',
          data: 'message',
          kind: 'receive',
          sourceId: state.windowIds.main,
          sourceKind: 'renderer',
        },
        {
          channel: 'receiveMessage',
          data: 'message-by-id',
          kind: 'receive',
          sourceId: state.windowIds.main,
          sourceKind: 'renderer',
        },
        {
          channel: 'receiveMessage',
          kind: 'wire',
          sourceId: state.windowIds.main,
          sourceKind: 'renderer',
        },
        {
          channel: 'receiveOnceMessage',
          data: 'first',
          kind: 'receive',
          sourceId: state.windowIds.main,
          sourceKind: 'renderer',
        },
      ]),
    );
  const events = await getEvents(sub);
  expect(
    events.filter((event) => event.channel === 'receiveOnceMessage'),
  ).toEqual([
    {
      channel: 'receiveOnceMessage',
      data: 'first',
      kind: 'receive',
      sourceId: state.windowIds.main,
      sourceKind: 'renderer',
    },
  ]);
  expect(events.some((event) => event.channel === 'unsubscribedMessage')).toBe(
    false,
  );
});

test('missing targets reject invoke and safely drop send', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  await clearEvents(sub);

  await expect(
    invokeToError(main, 'duplicate', {
      data: [1],
      target: { key: 'missing-workspace', role: 'sub' },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    remoteCode: 'IPC_TARGET_NOT_FOUND',
  });
  await expect(
    invokeToError(main, 'duplicate', {
      data: [1],
      target: { webContentsId: 999_999 },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    remoteCode: 'IPC_TARGET_NOT_FOUND',
  });
  await expect(
    invokeToError(main, 'duplicate', {
      data: [1],
      target: { webContentsId: 0 },
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    remoteCode: 'IPC_TARGET_NOT_FOUND',
  });

  await sendTo(main, 'receiveMessage', {
    data: ['dropped-unresolved-query'],
    target: { key: 'missing-workspace', role: 'sub' },
  });
  await expect
    .poll(() =>
      electronHarness.consumeWarning(
        /^\[electron-ipc-service\] IPC_TARGET_NOT_FOUND: Target did not resolve to a webContentsId$/,
      ),
    )
    .toBe(true);

  await sendTo(main, 'receiveMessage', {
    data: ['dropped-missing'],
    target: { webContentsId: 999_999 },
  });
  await expect
    .poll(() =>
      electronHarness.consumeWarning(
        /^\[electron-ipc-service\] IPC_TARGET_NOT_FOUND: webContents with id 999999 not found$/,
      ),
    )
    .toBe(true);
  expect(await getEvents(sub)).toEqual([]);
});

test('unserializable renderer responses fail without waiting for timeout', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  await localControl(sub, 'clear-reported-errors');

  await expect(
    invokeToError(main, 'unserializable', {
      target: { key: electronHarness.workspaceId, role: 'sub' },
      timeout: 1_000,
    }),
  ).resolves.toMatchObject({
    code: 'IPC_REMOTE_ERROR',
    remoteCode: 'IPC_SERIALIZATION_ERROR',
  });

  await expect
    .poll(() => localControl(sub, 'reported-errors'))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'IPC_SERIALIZATION_ERROR',
        }),
      ]),
    );
});

test('async onError rejections are observed without an unhandled rejection', async ({
  electronHarness,
}) => {
  const main = electronHarness.page('main');
  const sub = electronHarness.page('sub');
  await localControl(sub, 'clear-reported-errors');
  await localControl(sub, 'reject-reported-errors', true);

  await sendTo(main, 'throwRendererEvent', {
    target: { key: electronHarness.workspaceId, role: 'sub' },
  });
  await expect
    .poll(() => localControl(sub, 'reported-errors'))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'IPC_PROTOCOL_ERROR',
          message: 'renderer-event-boom',
        }),
      ]),
    );
  await expect
    .poll(() =>
      electronHarness.consumeRendererWarning(/onError failed.*rejection/i),
    )
    .toBe(true);
  await expect
    .poll(() =>
      electronHarness.consumeRendererWarning(
        /IPC_PROTOCOL_ERROR: renderer-event-boom/,
      ),
    )
    .toBe(true);
});
