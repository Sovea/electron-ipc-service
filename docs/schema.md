# Define an IPC schema

A schema is a TypeScript interface or type alias. Import it with `import type`
in Main and Preload. There is no registration step for the schema itself.

## Choose the receiver

Declare a channel on the side that **handles** it. All sections are optional.

| Section | What belongs here |
| --- | --- |
| `main` | Channels that Main handles for Preload |
| `renderer` | Channels that every window's Preload can handle |
| `renderers[role]` | Extra channels for one kind of window, with an optional instance key |
| `scopes` | Names and argument types for groups of broadcast recipients |

Each endpoint can declare three kinds of channels.

| Kind | Caller | Receiver | Contract |
| --- | --- | --- | --- |
| `requests` | `invoke` | `handle` | Arguments and the resolved reply type |
| `events` | `send` or `broadcast` | `on` | Arguments with a `void` return |
| `ports` | `connect` | `onConnect` | [Handshake arguments and a two-way contract](./message-port.md) |

Omit the handler's context and raw port from the argument list. The library
provides them. A request declared as `() => string` can have a synchronous or
asynchronous handler. The caller receives a `Promise<string>` either way.

## Type the page API

The [quick start](../README.md#quick-start) gives Preload a typed service.
To type `window.appApi` in a TypeScript renderer, include this declaration
in the renderer project alongside `ipc-schema.ts`.

```ts
// window.d.ts
import type { AppIpc } from './ipc-schema.js';

type Ping = AppIpc['main']['requests']['ping'];

declare global {
  interface Window {
    appApi: {
      ping: (...args: Parameters<Ping>) => Promise<Awaited<ReturnType<Ping>>>;
    };
  }
}
```

This describes only the function exposed through `contextBridge`. Adding a
channel to the schema does not automatically expose it to the page.

## Workspace example

The [routing](./routing.md) and [testing](./testing.md) guides use this
contract. There is one settings window and one editor per document. All
windows can receive theme updates.

```ts
// workspace-ipc.ts
export interface WorkspaceIpc {
  main: {
    events: { log: (message: string) => void };
  };
  renderer: {
    requests: { health: () => 'ready' };
    events: { themeChanged: (theme: 'light' | 'dark') => void };
  };
  renderers: {
    settings: {
      requests: { readSettings: () => { theme: string } };
    };
    editor: {
      key: string;
      requests: { getSelection: () => string };
      events: { reloadBuffer: () => void };
    };
  };
  scopes: {
    workspace: string;
    activeWindow: void;
  };
}
```

- Omit `key` for a singleton. A keyed role requires a matching second
  argument to `to`. A key can also be an object such as `{ workspaceId: string }`.
- Use `void` for a scope without an argument. The built-in `all` scope is
  reserved. Only common renderer events can be broadcast.
- Every request and event entry must be a function type. A role cannot
  redeclare a common renderer channel of the same kind. Requests and events
  have separate namespaces, so both can use the same name.
- The schema checks your TypeScript code at compile time. Send values that
  can cross IPC and [validate incoming data at runtime](./security.md).

[Back to the README](../README.md)
