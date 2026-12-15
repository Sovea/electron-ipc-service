# API reference

## Entry points

| Import | Exports and runtime |
| --- | --- |
| `@sovea/electron-ipc-service` | Shared types, `wrapPort`, `IpcErrorCode`, `IpcError`, `IpcRemoteError`, `IpcTimeoutError`. No Electron runtime import |
| `@sovea/electron-ipc-service/main` | `createService<Schema>(options)` for Main. Loads Electron on demand |
| `@sovea/electron-ipc-service/preload` | `createService<Schema, Role>(options)` for Preload. Imports `electron` statically (sandbox-safe, no `node:module`). Omit `Role` when the schema has no roles |
| `@sovea/electron-ipc-service/testing` | [`createTestEnv()`](./testing.md) for Node.js |

Electron `>=28.0.0`, Node.js `^18.0.0 || >=20.0.0`, ESM and CommonJS.
The package has no runtime dependencies. Electron is a peer dependency.

## Service options

| Option | Default | Purpose |
| --- | --- | --- |
| `namespace` | `'default'` | Match this value on both ends. Use 1–64 ASCII letters, digits, dots, underscores or hyphens |
| `requestTimeout` | `5000` | Milliseconds per request or handshake. Use `0` to disable |
| `onError` | Console warning | Receive asynchronous event, broadcast and protocol errors |

### Main options

| Option | Behavior |
| --- | --- |
| `mainFrameOnly` | Defaults to `true`. Rejects messages outside the sender's main frame |
| `authorize` | Optional [permission check](./security.md) for inbound renderer operations |
| `resolveTarget` | Required for named roles. Resolves a role and optional key to a WebContents ID |
| `resolveScope` | Required for custom scopes and for sending broadcasts, including `all` |
| `allowRendererRouting` | Defaults to `true` when `resolveTarget` is set, otherwise `false` |
| `allowRendererBroadcast` | Defaults to `true` when `resolveScope` is set, otherwise `false` |

For custom harnesses, Main accepts `ipcMain`, `webContents` and
`createMessageChannel` overrides. Preload accepts an `ipcRenderer` override.

## Calls and registrations

| Operation | Caller | Receiver |
| --- | --- | --- |
| Request a reply | `invoke(channel, ...args)` returns a promise | `handle` or `handleOnce` |
| Send a one-way event | `send(channel, ...args)` returns `void` | `on` or `once` |
| Open a raw port | `connect(channel, ...initArgs)` returns a promise | `onConnect` or `onConnectOnce` |
| Publish a common renderer event | `broadcast(channel, ...args)` returns `void` | `on` or `once` |

- Preload calls Main directly. Main and Preload both use [`to(...)`](./routing.md)
  for renderer targets and `scope(...).broadcast(...)` for groups.
- [`with({ timeout, signal })`](./cancellation.md) configures calls without
  changing the service defaults. [Wrapped ports](./message-port.md) also
  accept `transfer` in call options.
- Each registration returns an idempotent unsubscribe function. A channel
  can have one request handler, one connect handler and multiple event
  listeners.

## Handler context

Requests and events receive `(ctx, ...args)`. Connections receive
`(ctx, port, ...initArgs)`. Service contexts include `kind`, `channel`,
`source` and the Electron `event`.

| Handler | Additional fields |
| --- | --- |
| `MainRequestContext`, `MainConnectContext` | `signal` |
| `MainEventContext` | No additional fields |
| `RendererRequestContext`, `RendererConnectContext` | `signal` |
| `RendererEventContext` | `delivery` with `kind: 'direct'` or `kind: 'broadcast'` and a `scope` |
| `PortRequestContext` | `kind`, `channel`, `ports`, `signal` and `transfer(...items)` |
| `PortEventContext` | `kind`, `channel` and `ports` |

Main sees a renderer source with `kind: 'renderer'` and `webContentsId`.
Preload sees either that original renderer source or `{ kind: 'main' }`.
A broadcast scope has a `name` and an optional `value`. Port contexts carry
transferred ports in `ports` and omit the Electron event and source.

## Error codes

Catch `IpcError` and inspect `error.code`. For a failure returned by a peer,
`IpcRemoteError.code` is `IPC_REMOTE_ERROR`. Read `remoteCode` and
`remoteName` for the original failure. For example, a missing editor can
produce `IPC_TARGET_NOT_FOUND` in Main and the same value as `remoteCode`
in the calling Preload.

| Code | Meaning |
| --- | --- |
| `IPC_ABORTED` | The caller aborted the operation |
| `IPC_FORBIDDEN` | Frame validation or authorization denied access |
| `IPC_HANDLER_ALREADY_REGISTERED` | A request or connect handler already owns the channel |
| `IPC_INVALID_TARGET` | The target, resolver or resolved ID is invalid |
| `IPC_PORT_CLOSED` | The wrapped port closed |
| `IPC_PROTOCOL_ERROR` | Invalid message or timeout, or a required handler is missing |
| `IPC_REMOTE_ERROR` | The remote endpoint returned an error |
| `IPC_SERIALIZATION_ERROR` | A payload or reply could not be cloned |
| `IPC_SERVICE_DISPOSED` | The local service was disposed |
| `IPC_TARGET_NOT_FOUND` | The destination is unresolved, unavailable or has navigated away |
| `IPC_TIMEOUT` | The deadline expired (`IpcTimeoutError`) |

## Lifecycle

- A one-shot service handler is claimed after validation and authorization,
  immediately before execution. Denials leave it available. Under concurrent
  authorization, the first valid claimant wins. A thrown error consumes it.
- Main accepts replies only from the expected target. Destruction, renderer
  process loss or cross-document main-frame navigation ends pending work
  for that document. Same-document navigation preserves it.
- `dispose()` removes the service's registrations and rejects local pending
  requests and connections. Close previously delivered ports separately.
- A Main service without routing or broadcast installs no routing handlers.
  Cancellation listeners are active while calls are in flight.

## Updating an existing app

Wire channels use the prefix `@sovea/ipc:<namespace>:`. For example,
`main:req:ping`, `main:evt:ping` and `main:port:frames` identify separate
channels under that prefix. The equivalent renderer channels use
`renderer:req:`, `renderer:evt:` and `renderer:port:`.

Upgrading from `0.1.0` to `0.2.0` is a breaking change:

- Replace the removed `./renderer` entry point and v0.1 classes
  (`IpcMainService`, `IpcRendererService`, `create`, `createForInterRenderers`)
  with `@sovea/electron-ipc-service/main` (`createService`),
  `@sovea/electron-ipc-service/preload` (`createService`), and
  `@sovea/electron-ipc-service` (shared errors, types and `wrapPort`).
- Package outputs moved from ESM-only `esm/` to dual ESM/CJS `dist/` with
  zero runtime dependencies.

Rebuild Main, Preload and port peers together on the same package version so
request envelopes, routed request IDs and cancellation frames match across
processes. Custom adapters must forward the complete envelopes and
cancellation messages.

[Back to the README](../README.md)
