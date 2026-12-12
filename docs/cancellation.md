# Timeouts and cancellation

Use `.with({ timeout, signal })` on a request or a connection handshake.
The timeout includes the time Main spends awaiting authorization.

## Cancel a search

Define the resolved result in the contract. The caller and receiver each
get a local signal. You do not pass an `AbortSignal` as a channel argument.

```ts
// search-ipc.ts
export interface SearchIpc {
  main: { requests: { search: (query: string) => string[] } };
}
```

An input handler in Preload can cancel the previous search as the user types.

```ts
// search-preload.ts
import { IpcError, IpcErrorCode } from '@sovea/electron-ipc-service';
import { createService } from '@sovea/electron-ipc-service/preload';
import type { SearchIpc } from './search-ipc.js';

const ipc = createService<SearchIpc>();
let previous: AbortController | undefined;

export async function search(query: string) {
  previous?.abort();
  const controller = new AbortController();
  previous = controller;
  try {
    return await ipc.with({ timeout: 2_000, signal: controller.signal })
      .invoke('search', query);
  } catch (error) {
    if (error instanceof IpcError && error.code === IpcErrorCode.Aborted) {
      return undefined; // A newer search replaced this one.
    }
    throw error;
  } finally {
    if (previous === controller) previous = undefined;
  }
}
```

In Main, pass `ctx.signal` to the operation doing the work. Here
`findMatches` is your application's search function.

```ts
// search-main.ts
import { createService } from '@sovea/electron-ipc-service/main';
import type { SearchIpc } from './search-ipc.js';

const ipc = createService<SearchIpc>();

export function registerSearch(
  findMatches: (query: string, signal: AbortSignal) => Promise<string[]>,
) {
  return ipc.handle('search', async ({ signal }, query) => {
    if (typeof query !== 'string') throw new TypeError('Expected a query');
    const results = await findMatches(query, signal);
    signal.throwIfAborted();
    return results;
  });
}
```

## Choose a deadline

| `timeout` in milliseconds | Effect |
| --- | --- |
| Omitted | Inherits `requestTimeout`, which defaults to 5,000 ms |
| Positive finite number | Overrides the default for this call |
| `0` | Disables the timer. Cancellation and disconnects still work |
| Negative or non-finite | Fails with `IPC_PROTOCOL_ERROR` |

Use `.with()` before or after `.to()`. Repeated calls merge options, with
the latest specified value winning. For example,
`ipc.with({ timeout: 500 }).with({ signal }).to('settings').invoke('readSettings')`
retains both the deadline and signal.

## What stops

- The caller's waiting promise rejects with `IPC_ABORTED` on local abort or
  `IPC_TIMEOUT` on local timeout. Cancellation propagates through Main to a
  routed target. Each hop tracks its own request ID.
- Main tracks the operation before `authorize` runs. The authorization hook
  and the local handler share a signal. A cancelled authorization cannot
  start the handler later.
- The library releases its pending operation even if the handler ignores
  cancellation. Application work stops cooperatively. Pass the signal to
  cancellable APIs and check it before committing side effects. Completed
  writes remain committed.
- A connection signal covers its handshake. After delivery, close the port
  explicitly. Each [wrapped port](./message-port.md) request has its own
  signal. Closing the port aborts active incoming requests.
- One-way events have no pending reply to cancel.

See [error codes and lifecycle](./api-reference.md#error-codes) for the
difference between a local failure and a remote error.

[Back to the README](../README.md)
