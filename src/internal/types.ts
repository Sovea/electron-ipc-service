import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  IpcRendererEvent,
  MessagePortMain,
} from 'electron';
import type { IpcError } from './errors.js';

export type Promisable<T> = T | PromiseLike<T>;

export type AnyFn = (...args: never[]) => unknown;

type FnParams<T> = T extends (...args: infer P) => unknown ? P : never;
type FnReturn<T> = T extends (...args: never[]) => infer R ? Awaited<R> : never;

export type EmptyMap = Record<never, never>;

export type Unsubscribe = () => void;

export type RendererMessagePort = IpcRendererEvent['ports'][number];

// biome-ignore lint/suspicious/noConfusingVoidType: intentionally matches both void and undefined scope declarations
type IsVoidLike<T> = [T] extends [void] ? true : false;

type NormalizeFnMap<T> = [T] extends [never]
  ? EmptyMap
  : T extends object
    ? { [K in keyof T]: Extract<T[K], AnyFn> }
    : EmptyMap;

type NormalizePortMap<T> = [T] extends [never]
  ? EmptyMap
  : T extends object
    ? { [K in keyof T]: T[K] }
    : EmptyMap;

type SafeProp<T, K extends PropertyKey> = K extends keyof T
  ? NonNullable<T[K]>
  : never;

type EndpointRequestsOf<E> = [E] extends [never]
  ? EmptyMap
  : NormalizeFnMap<SafeProp<E, 'requests'>>;

type EndpointEventsOf<E> = [E] extends [never]
  ? EmptyMap
  : NormalizeFnMap<SafeProp<E, 'events'>>;

type EndpointPortsOf<E> = [E] extends [never]
  ? EmptyMap
  : NormalizePortMap<SafeProp<E, 'ports'>>;

export type MainRequests<S> = EndpointRequestsOf<SafeProp<S, 'main'>>;
export type MainEvents<S> = EndpointEventsOf<SafeProp<S, 'main'>>;
export type MainPorts<S> = EndpointPortsOf<SafeProp<S, 'main'>>;
export type RendererCommonRequests<S> = EndpointRequestsOf<
  SafeProp<S, 'renderer'>
>;
export type RendererCommonEvents<S> = EndpointEventsOf<SafeProp<S, 'renderer'>>;
export type RendererCommonPorts<S> = EndpointPortsOf<SafeProp<S, 'renderer'>>;

type RenderersOf<S> = [SafeProp<S, 'renderers'>] extends [never]
  ? EmptyMap
  : SafeProp<S, 'renderers'> extends object
    ? SafeProp<S, 'renderers'>
    : EmptyMap;

export type RendererRole<S> = Extract<keyof RenderersOf<S>, string | number>;

export type RoleKey<
  S,
  R extends RendererRole<S>,
> = R extends keyof RenderersOf<S>
  ? NonNullable<RenderersOf<S>[R]> extends infer RoleDef
    ? 'key' extends keyof RoleDef
      ? RoleDef extends { readonly key?: infer K }
        ? IsVoidLike<K> extends true
          ? never
          : K
        : never
      : never
    : never
  : never;

type RoleSpecificRequests<
  S,
  R extends RendererRole<S>,
> = R extends keyof RenderersOf<S>
  ? EndpointRequestsOf<NonNullable<RenderersOf<S>[R]>>
  : EmptyMap;

type RoleSpecificEvents<
  S,
  R extends RendererRole<S>,
> = R extends keyof RenderersOf<S>
  ? EndpointEventsOf<NonNullable<RenderersOf<S>[R]>>
  : EmptyMap;

type RoleSpecificPorts<
  S,
  R extends RendererRole<S>,
> = R extends keyof RenderersOf<S>
  ? EndpointPortsOf<NonNullable<RenderersOf<S>[R]>>
  : EmptyMap;

type MergeFnMaps<A extends object, B extends object> = {
  [K in keyof A | keyof B]: K extends keyof B
    ? Extract<B[K], AnyFn>
    : K extends keyof A
      ? Extract<A[K], AnyFn>
      : never;
};

type MergeObjectMaps<A extends object, B extends object> = {
  [K in keyof A | keyof B]: K extends keyof B
    ? B[K]
    : K extends keyof A
      ? A[K]
      : never;
};

export type RoleEndpointRequests<S, R extends RendererRole<S>> = MergeFnMaps<
  RendererCommonRequests<S>,
  RoleSpecificRequests<S, R>
>;

export type RoleEndpointEvents<S, R extends RendererRole<S>> = MergeFnMaps<
  RendererCommonEvents<S>,
  RoleSpecificEvents<S, R>
>;

export type RoleEndpointPorts<S, R extends RendererRole<S>> = MergeObjectMaps<
  RendererCommonPorts<S>,
  RoleSpecificPorts<S, R>
>;

export type AllSpecificRequestKeys<S> = [RendererRole<S>] extends [never]
  ? never
  : {
      [R in RendererRole<S>]: keyof RoleSpecificRequests<S, R> & string;
    }[RendererRole<S>];

export type AllSpecificEventKeys<S> = [RendererRole<S>] extends [never]
  ? never
  : {
      [R in RendererRole<S>]: keyof RoleSpecificEvents<S, R> & string;
    }[RendererRole<S>];

export type AllSpecificPortKeys<S> = [RendererRole<S>] extends [never]
  ? never
  : {
      [R in RendererRole<S>]: keyof RoleSpecificPorts<S, R> & string;
    }[RendererRole<S>];

export type CommonChannelConflicts<S> =
  | (keyof RendererCommonRequests<S> & AllSpecificRequestKeys<S>)
  | (keyof RendererCommonEvents<S> & AllSpecificEventKeys<S>)
  | (keyof RendererCommonPorts<S> & AllSpecificPortKeys<S>);

export type PortInitParams<P> = [SafeProp<P, 'init'>] extends [never]
  ? []
  : FnParams<Extract<SafeProp<P, 'init'>, AnyFn>>;

export type PortRole = 'client' | 'server';

type PortServerRequests<P> = EndpointRequestsOf<SafeProp<P, 'server'>>;
type PortServerEvents<P> = EndpointEventsOf<SafeProp<P, 'server'>>;
type PortClientRequests<P> = EndpointRequestsOf<SafeProp<P, 'client'>>;
type PortClientEvents<P> = EndpointEventsOf<SafeProp<P, 'client'>>;

export type PortOutboundRequests<
  P,
  Role extends PortRole,
> = Role extends 'client' ? PortServerRequests<P> : PortClientRequests<P>;
export type PortOutboundEvents<P, Role extends PortRole> = Role extends 'client'
  ? PortServerEvents<P>
  : PortClientEvents<P>;
export type PortInboundRequests<
  P,
  Role extends PortRole,
> = Role extends 'client' ? PortClientRequests<P> : PortServerRequests<P>;
export type PortInboundEvents<P, Role extends PortRole> = Role extends 'client'
  ? PortClientEvents<P>
  : PortServerEvents<P>;

type ScopesOf<S> = [SafeProp<S, 'scopes'>] extends [never]
  ? EmptyMap
  : SafeProp<S, 'scopes'> extends object
    ? SafeProp<S, 'scopes'>
    : EmptyMap;

export type CustomScopeName<S> = Extract<keyof ScopesOf<S>, string>;
export type ScopeName<S> = 'all' | CustomScopeName<S>;

export type ScopeValue<S, Name extends ScopeName<S>> = Name extends 'all'
  ? never
  : Name extends keyof ScopesOf<S>
    ? IsVoidLike<ScopesOf<S>[Name]> extends true
      ? never
      : ScopesOf<S>[Name]
    : never;

export type BroadcastScopeEntry<
  S,
  Name extends ScopeName<S>,
> = Name extends ScopeName<S>
  ? [ScopeValue<S, Name>] extends [never]
    ? { readonly name: Name }
    : { readonly name: Name; readonly value: ScopeValue<S, Name> }
  : never;

export type BroadcastScopeValue<S = IpcSchema> = [CustomScopeName<S>] extends [
  never,
]
  ? { readonly name: 'all' }
  :
      | { readonly name: 'all' }
      | {
          [K in CustomScopeName<S>]: BroadcastScopeEntry<S, K>;
        }[CustomScopeName<S>];

export type AnyBroadcastScopeValue =
  | { readonly name: 'all' }
  | { readonly name: string; readonly value?: unknown };

// Schema validation types (supports plain interfaces and type aliases)
type ValidateFnMap<T> = {
  [K in keyof T]: AnyFn;
};

type ValidatePortEndpoint<T> = {
  [K in keyof T]: K extends 'requests' | 'events'
    ? T[K] extends undefined
      ? undefined
      : NonNullable<T[K]> extends object
        ? ValidateFnMap<NonNullable<T[K]>>
        : never
    : never;
};

export type ValidatePortContract<T> = {
  [K in keyof T]: K extends 'init'
    ? T[K] extends undefined
      ? undefined
      : AnyFn
    : K extends 'client' | 'server'
      ? T[K] extends undefined
        ? undefined
        : NonNullable<T[K]> extends object
          ? ValidatePortEndpoint<NonNullable<T[K]>>
          : never
      : never;
};

type ValidatePortMap<T> = {
  [K in keyof T]: NonNullable<T[K]> extends object
    ? ValidatePortContract<NonNullable<T[K]>>
    : never;
};

type ValidateEndpoint<T> = {
  [K in keyof T]: K extends 'requests' | 'events'
    ? T[K] extends undefined
      ? undefined
      : NonNullable<T[K]> extends object
        ? ValidateFnMap<NonNullable<T[K]>>
        : never
    : K extends 'ports'
      ? T[K] extends undefined
        ? undefined
        : NonNullable<T[K]> extends object
          ? ValidatePortMap<NonNullable<T[K]>>
          : never
      : never;
};

type ValidateRoleEndpoint<T> = {
  [K in keyof T]: K extends 'key'
    ? unknown
    : K extends 'requests' | 'events'
      ? T[K] extends undefined
        ? undefined
        : NonNullable<T[K]> extends object
          ? ValidateFnMap<NonNullable<T[K]>>
          : never
      : K extends 'ports'
        ? T[K] extends undefined
          ? undefined
          : NonNullable<T[K]> extends object
            ? ValidatePortMap<NonNullable<T[K]>>
            : never
        : never;
};

type ValidateRenderers<T> = {
  [Role in keyof T]: T[Role] extends undefined
    ? undefined
    : NonNullable<T[Role]> extends object
      ? ValidateRoleEndpoint<NonNullable<T[Role]>>
      : never;
};

type ValidateScopes<T> = {
  [K in keyof T]: K extends 'all' ? never : unknown;
};

type ValidateSchemaShape<S> = {
  [K in keyof S]: K extends 'main' | 'renderer'
    ? S[K] extends undefined
      ? undefined
      : NonNullable<S[K]> extends object
        ? ValidateEndpoint<NonNullable<S[K]>>
        : never
    : K extends 'renderers'
      ? S[K] extends undefined
        ? undefined
        : NonNullable<S[K]> extends object
          ? ValidateRenderers<NonNullable<S[K]>>
          : never
      : K extends 'scopes'
        ? S[K] extends undefined
          ? undefined
          : NonNullable<S[K]> extends object
            ? ValidateScopes<NonNullable<S[K]>>
            : never
        : never;
};

export type ValidateIpcSchema<S> = [CommonChannelConflicts<S>] extends [never]
  ? ValidateSchemaShape<S>
  : {
      readonly __commonRendererChannelConflict__: CommonChannelConflicts<S>;
    };

/**
 * Optional reference shape for a bidirectional `MessagePort` contract.
 * User port contracts do not need to `extends PortContract`; plain `interface` and `type` declarations work directly.
 */
export interface PortContract {
  readonly init?: AnyFn;
  readonly server?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
  };
  readonly client?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
  };
}

/**
 * Optional reference shape for documenting IPC schemas.
 * User schemas do not need to `extends IpcSchema`; plain `interface` and `type` declarations work directly.
 */
export interface IpcSchema {
  readonly main?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
    readonly ports?: Record<string, PortContract>;
  };
  readonly renderer?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
    readonly ports?: Record<string, PortContract>;
  };
  readonly renderers?: Record<
    string | number,
    {
      readonly key?: unknown;
      readonly requests?: Record<string, AnyFn>;
      readonly events?: Record<string, AnyFn>;
      readonly ports?: Record<string, PortContract>;
    }
  >;
  readonly scopes?: Record<string, unknown>;
}

// Sources, deliveries, and handler contexts
export interface MainIpcSource {
  readonly kind: 'main';
}

export interface RendererIpcSource {
  readonly kind: 'renderer';
  readonly webContentsId: number;
}

export type IpcSource = MainIpcSource | RendererIpcSource;

export type RendererEventDelivery<S = IpcSchema> =
  | { readonly kind: 'direct' }
  | {
      readonly kind: 'broadcast';
      readonly scope: BroadcastScopeValue<S>;
    };

export interface IpcContextBase<
  K extends 'request' | 'event' | 'connect',
  Src extends IpcSource,
  Evt,
  C extends string = string,
> {
  readonly kind: K;
  readonly channel: C;
  readonly source: Src;
  readonly event: Evt;
}

export type MainRequestContext<C extends string = string> = IpcContextBase<
  'request',
  RendererIpcSource,
  IpcMainInvokeEvent,
  C
> & { readonly signal: AbortSignal };

export type MainEventContext<C extends string = string> = IpcContextBase<
  'event',
  RendererIpcSource,
  IpcMainEvent,
  C
>;

export type MainConnectContext<C extends string = string> = IpcContextBase<
  'connect',
  RendererIpcSource,
  IpcMainInvokeEvent,
  C
> & { readonly signal: AbortSignal };

export type RendererRequestContext<C extends string = string> = IpcContextBase<
  'request',
  IpcSource,
  IpcRendererEvent,
  C
> & { readonly signal: AbortSignal };

export type RendererEventContext<
  C extends string = string,
  S = IpcSchema,
> = IpcContextBase<'event', IpcSource, IpcRendererEvent, C> & {
  readonly delivery: RendererEventDelivery<S>;
};

export type RendererConnectContext<C extends string = string> = IpcContextBase<
  'connect',
  IpcSource,
  IpcRendererEvent,
  C
> & { readonly signal: AbortSignal };

export type RequestHandler<
  FnMap extends Record<string, AnyFn>,
  K extends keyof FnMap & string,
  Ctx,
> = (
  context: Ctx,
  ...args: FnParams<FnMap[K]>
) => Promisable<FnReturn<FnMap[K]>>;

export type EventListener<
  FnMap extends Record<string, AnyFn>,
  K extends keyof FnMap & string,
  Ctx,
> = (context: Ctx, ...args: FnParams<FnMap[K]>) => Promisable<void>;

export type ConnectHandler<
  PortMap extends Record<string, unknown>,
  K extends keyof PortMap & string,
  Ctx,
  Port,
> = (
  context: Ctx,
  port: Port,
  ...args: PortInitParams<PortMap[K]>
) => Promisable<void>;

// Raw port & typed IpcPort contracts (zero Electron runtime dependency)
export interface DomMessagePortLike {
  postMessage(message: unknown): void;
  postMessage(message: unknown, transfer: never[]): void;
  addEventListener(type: 'message', listener: (event: unknown) => void): void;
  removeEventListener(
    type: 'message',
    listener: (event: unknown) => void,
  ): void;
  start(): void;
  close(): void;
}

export interface NodeMessagePortLike {
  postMessage(message: unknown): void;
  postMessage(message: unknown, transfer: never[]): void;
  on(event: 'message', listener: (event: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off?(event: 'message', listener: (event: unknown) => void): unknown;
  off?(event: 'close', listener: () => void): unknown;
  removeListener?(
    event: 'message',
    listener: (event: unknown) => void,
  ): unknown;
  removeListener?(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

export type RawMessagePort = DomMessagePortLike | NodeMessagePortLike;

export interface MessageChannelPair<Port = MessagePortMain> {
  readonly port1: Port;
  readonly port2: Port;
}

export interface PortCallOptions extends CallOptions {
  /**
   * Optional transferable objects (e.g. `ArrayBuffer`, `MessagePort`, `ImageBitmap`)
   * transferred with the message.
   *
   * Note: Electron's `MessagePortMain` (used in Main and `UtilityProcess`) only
   * supports transferring `MessagePort` instances, not `ArrayBuffer`s. Only pass
   * `ArrayBuffer`s in `transfer` when both ends are DOM `MessagePort`s (e.g.
   * Renderer <-> Renderer or Renderer <-> Web Worker).
   */
  readonly transfer?: readonly unknown[];
}

export interface PortRequestContext<C extends string = string> {
  readonly signal: AbortSignal;
  readonly kind: 'request';
  readonly channel: C;
  readonly ports: readonly RawMessagePort[];
  /**
   * Mark one or more transferable objects to be transferred with the request reply.
   *
   * Note: Only pass `ArrayBuffer`s when the peer is a DOM `MessagePort` (not
   * Electron's `MessagePortMain`).
   */
  transfer(...items: readonly unknown[]): void;
}

export interface PortEventContext<C extends string = string> {
  readonly kind: 'event';
  readonly channel: C;
  readonly ports: readonly RawMessagePort[];
}

export interface PortCloseEvent {
  readonly remote: boolean;
  readonly reason?: string;
}

export interface WrapPortOptions {
  /**
   * Default timeout for `port.invoke()` requests in milliseconds. Use 0 to disable.
   * @default 5000
   */
  readonly requestTimeout?: number;
  /**
   * Automatically call `rawPort.start()` on a microtask after wrapping so synchronous
   * handler/listener registrations do not miss buffered messages.
   * Set to `false` to defer starting until `port.start()` is called explicitly.
   * @default true
   */
  readonly autoStart?: boolean;
  /**
   * Diagnostic callback for asynchronous event, close, and protocol errors.
   */
  readonly onError?: (error: IpcError) => void | PromiseLike<void>;
}

export interface IpcPortCallHandle<
  OutboundRequests extends Record<string, AnyFn>,
  OutboundEvents extends Record<string, AnyFn>,
> {
  invoke<C extends keyof OutboundRequests & string>(
    channel: C,
    ...args: FnParams<OutboundRequests[C]>
  ): Promise<FnReturn<OutboundRequests[C]>>;
  send<C extends keyof OutboundEvents & string>(
    channel: C,
    ...args: FnParams<OutboundEvents[C]>
  ): void;
  with(
    options: PortCallOptions,
  ): IpcPortCallHandle<OutboundRequests, OutboundEvents>;
}

export interface IpcPort<
  Contract extends ValidatePortContract<Contract> = PortContract,
  Role extends PortRole = 'client',
> extends IpcPortCallHandle<
    PortOutboundRequests<Contract, Role>,
    PortOutboundEvents<Contract, Role>
  > {
  readonly raw: RawMessagePort;
  readonly closed: boolean;
  handle<C extends keyof PortInboundRequests<Contract, Role> & string>(
    channel: C,
    listener: RequestHandler<
      PortInboundRequests<Contract, Role>,
      C,
      PortRequestContext<C>
    >,
  ): Unsubscribe;
  handleOnce<C extends keyof PortInboundRequests<Contract, Role> & string>(
    channel: C,
    listener: RequestHandler<
      PortInboundRequests<Contract, Role>,
      C,
      PortRequestContext<C>
    >,
  ): Unsubscribe;
  on<C extends keyof PortInboundEvents<Contract, Role> & string>(
    channel: C,
    listener: EventListener<
      PortInboundEvents<Contract, Role>,
      C,
      PortEventContext<C>
    >,
  ): Unsubscribe;
  once<C extends keyof PortInboundEvents<Contract, Role> & string>(
    channel: C,
    listener: EventListener<
      PortInboundEvents<Contract, Role>,
      C,
      PortEventContext<C>
    >,
  ): Unsubscribe;
  start(): void;
  onClose(listener: (event: PortCloseEvent) => void): Unsubscribe;
  close(reason?: string): void;
  dispose(): void;
}

// Call options & handles
export interface CallOptions {
  /** Override request timeout in milliseconds. Use 0 to disable timeout for this call. */
  readonly timeout?: number;
  /** Optional AbortSignal to cancel the pending request locally. */
  readonly signal?: AbortSignal;
}

export interface WebContentsTarget {
  readonly webContentsId: number;
}

export interface RoleTargetHandle<
  S,
  R extends RendererRole<S>,
  Port = RendererMessagePort,
> {
  invoke<C extends keyof RoleEndpointRequests<S, R> & string>(
    channel: C,
    ...args: FnParams<RoleEndpointRequests<S, R>[C]>
  ): Promise<FnReturn<RoleEndpointRequests<S, R>[C]>>;
  send<C extends keyof RoleEndpointEvents<S, R> & string>(
    channel: C,
    ...args: FnParams<RoleEndpointEvents<S, R>[C]>
  ): void;
  connect<C extends keyof RoleEndpointPorts<S, R> & string>(
    channel: C,
    ...args: PortInitParams<RoleEndpointPorts<S, R>[C]>
  ): Promise<Port>;
  with(options: CallOptions): RoleTargetHandle<S, R, Port>;
}

export interface DirectTargetHandle<S, Port = RendererMessagePort> {
  invoke<C extends keyof RendererCommonRequests<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonRequests<S>[C]>
  ): Promise<FnReturn<RendererCommonRequests<S>[C]>>;
  invoke<C extends AllSpecificRequestKeys<S> & string>(
    channel: C,
    ...args: unknown[]
  ): Promise<unknown>;
  send<C extends keyof RendererCommonEvents<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonEvents<S>[C]>
  ): void;
  send<C extends AllSpecificEventKeys<S> & string>(
    channel: C,
    ...args: unknown[]
  ): void;
  connect<C extends keyof RendererCommonPorts<S> & string>(
    channel: C,
    ...args: PortInitParams<RendererCommonPorts<S>[C]>
  ): Promise<Port>;
  connect<C extends AllSpecificPortKeys<S> & string>(
    channel: C,
    ...args: unknown[]
  ): Promise<Port>;
  with(options: CallOptions): DirectTargetHandle<S, Port>;
}

export interface ScopeHandle<S> {
  broadcast<C extends keyof RendererCommonEvents<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonEvents<S>[C]>
  ): void;
}

// Targetable roles for Preload (excludes singleton self-role; allows keyed self-role)
export type TargetableRole<S, SelfRole extends RendererRole<S> | never> = [
  SelfRole,
] extends [never]
  ? RendererRole<S>
  : {
      [R in RendererRole<S>]: R extends SelfRole
        ? [RoleKey<S, R>] extends [never]
          ? never
          : R
        : R;
    }[RendererRole<S>];

export type RoleTargetArgs<S, R extends RendererRole<S>> = [
  RoleKey<S, R>,
] extends [never]
  ? [role: R]
  : [role: R, key: RoleKey<S, R>];

export type ScopeArgs<S, Name extends ScopeName<S>> = [
  ScopeValue<S, Name>,
] extends [never]
  ? [name: Name]
  : [name: Name, value: ScopeValue<S, Name>];

// Main-side resolvers, authorization, and injectable contracts
export type TargetResolverMap<S> = {
  readonly [R in RendererRole<S>]: [RoleKey<S, R>] extends [never]
    ? () => number | undefined
    : (key: RoleKey<S, R>) => number | undefined;
};

export type TargetResolverFn<S> = [RendererRole<S>] extends [never]
  ? never
  : (
      ...target: {
        [R in RendererRole<S>]: RoleTargetArgs<S, R>;
      }[RendererRole<S>]
    ) => number | undefined;

export type TargetResolver<S> = TargetResolverMap<S> | TargetResolverFn<S>;

export interface ScopeResolverContext<
  S = IpcSchema,
  Name extends ScopeName<S> = ScopeName<S>,
> {
  readonly channel: keyof RendererCommonEvents<S> & string;
  readonly scope: BroadcastScopeEntry<S, Name>;
  readonly source: IpcSource;
  /** Present when the broadcast was initiated by a renderer; undefined for Main-originated broadcasts. */
  readonly event?: IpcMainEvent;
}

export type ScopeResolverMap<S> = {
  readonly all: (ctx: ScopeResolverContext<S, 'all'>) => Iterable<number>;
} & {
  readonly [K in CustomScopeName<S>]: [ScopeValue<S, K>] extends [never]
    ? (ctx: ScopeResolverContext<S, K>) => Iterable<number>
    : (
        value: ScopeValue<S, K>,
        ctx: ScopeResolverContext<S, K>,
      ) => Iterable<number>;
};

export type ScopeResolverFn<S> = (
  ctx: ScopeResolverContext<S>,
) => Iterable<number>;

export type ScopeResolver<S> = ScopeResolverMap<S> | ScopeResolverFn<S>;

export type AuthorizeAction =
  | 'request'
  | 'event'
  | 'connect'
  | 'route-request'
  | 'route-event'
  | 'route-connect'
  | 'broadcast';

export interface AuthorizeContext {
  /** Shared with the handler and aborted if this operation expires. */
  readonly signal: AbortSignal;
  readonly action: AuthorizeAction;
  readonly channel: string;
  readonly source: RendererIpcSource;
  readonly event: IpcMainInvokeEvent | IpcMainEvent;
  readonly target?:
    | { readonly role: string | number; readonly key?: unknown }
    | { readonly webContentsId: number };
  readonly scope?: AnyBroadcastScopeValue;
}

export interface IpcServiceBaseOptions {
  /**
   * Logical namespace isolating IPC channels (`@sovea/ipc:<namespace>:*`).
   * @default "default"
   */
  readonly namespace?: string;
  /**
   * Default timeout for requests in milliseconds. Use 0 to disable.
   * @default 5000
   */
  readonly requestTimeout?: number;
  /**
   * Diagnostic callback for asynchronous event, broadcast, and protocol errors.
   */
  readonly onError?: (error: IpcError) => void | PromiseLike<void>;
}

/**
 * Minimal Electron `ipcMain` contract, injectable for tests or custom harnesses.
 */
export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void;
  handleOnce(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void;
  removeHandler(channel: string): void;
  on(
    channel: string,
    listener: (event: IpcMainEvent, ...args: unknown[]) => void,
  ): void;
  once(
    channel: string,
    listener: (event: IpcMainEvent, ...args: unknown[]) => void,
  ): void;
  off(
    channel: string,
    listener: (event: IpcMainEvent, ...args: unknown[]) => void,
  ): void;
}

/**
 * Minimal Electron `WebContents` contract, injectable for tests or custom harnesses.
 */
export interface WebContentsLike {
  readonly id: number;
  readonly mainFrame?: unknown;
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  postMessage?(channel: string, message: unknown, transfer?: unknown[]): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/**
 * Minimal Electron `webContents` lookup contract.
 */
export interface WebContentsLookup {
  fromId(id: number): WebContentsLike | undefined;
}

/**
 * Minimal Electron `ipcRenderer` contract, injectable for tests or custom harnesses.
 */
export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  send(channel: string, ...args: unknown[]): void;
  on(
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ): void;
  once(
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ): void;
  off(
    channel: string,
    listener: (event: IpcRendererEvent, ...args: unknown[]) => void,
  ): void;
}

export interface MainServiceCommonOptions extends IpcServiceBaseOptions {
  /**
   * Reject inbound IPC messages from subframes (iframes) or detached frames.
   * @default true
   */
  readonly mainFrameOnly?: boolean;
  /**
   * Optional application authorization hook evaluated for inbound renderer messages.
   */
  readonly authorize?: (context: AuthorizeContext) => Promisable<boolean>;
  /**
   * Enable renderer-to-renderer routing (`to().invoke` / `to().send` / `to().connect`).
   * Defaults to `true` when `resolveTarget` is provided, and `false` otherwise.
   */
  readonly allowRendererRouting?: boolean;
  /**
   * Enable renderer-initiated broadcasts (`broadcast` / `scope().broadcast`).
   * Defaults to `true` when `resolveScope` is provided, and `false` otherwise.
   */
  readonly allowRendererBroadcast?: boolean;
  /** Optional `ipcMain` override for tests. Defaults to Electron's `ipcMain`. */
  readonly ipcMain?: IpcMainLike;
  /** Optional `webContents` lookup override for tests. Defaults to Electron's `webContents`. */
  readonly webContents?: WebContentsLookup;
  /** Optional `MessageChannelMain` factory override for tests. Defaults to Electron's `MessageChannelMain`. */
  readonly createMessageChannel?: () => MessageChannelPair<RawMessagePort>;
}

type MainTargetOption<S> = [RendererRole<S>] extends [never]
  ? { readonly resolveTarget?: undefined }
  : { readonly resolveTarget: TargetResolver<S> };

type MainScopeOption<S> = [CustomScopeName<S>] extends [never]
  ? { readonly resolveScope?: ScopeResolver<S> }
  : { readonly resolveScope: ScopeResolver<S> };

export type MainServiceOptions<S> = MainServiceCommonOptions &
  MainTargetOption<S> &
  MainScopeOption<S>;

export type MainServiceArgs<S> = [RendererRole<S>] extends [never]
  ? [CustomScopeName<S>] extends [never]
    ? [options?: MainServiceOptions<S>]
    : [options: MainServiceOptions<S>]
  : [options: MainServiceOptions<S>];

export interface MainCallHandle<S> {
  to<R extends RendererRole<S>>(
    ...args: RoleTargetArgs<S, R>
  ): RoleTargetHandle<S, R, MessagePortMain>;
  to(target: WebContentsTarget): DirectTargetHandle<S, MessagePortMain>;
  with(options: CallOptions): MainCallHandle<S>;
}

export interface MainService<S> extends MainCallHandle<S> {
  handle<C extends keyof MainRequests<S> & string>(
    channel: C,
    listener: RequestHandler<MainRequests<S>, C, MainRequestContext<C>>,
  ): Unsubscribe;
  handleOnce<C extends keyof MainRequests<S> & string>(
    channel: C,
    listener: RequestHandler<MainRequests<S>, C, MainRequestContext<C>>,
  ): Unsubscribe;
  on<C extends keyof MainEvents<S> & string>(
    channel: C,
    listener: EventListener<MainEvents<S>, C, MainEventContext<C>>,
  ): Unsubscribe;
  once<C extends keyof MainEvents<S> & string>(
    channel: C,
    listener: EventListener<MainEvents<S>, C, MainEventContext<C>>,
  ): Unsubscribe;
  onConnect<C extends keyof MainPorts<S> & string>(
    channel: C,
    listener: ConnectHandler<
      MainPorts<S>,
      C,
      MainConnectContext<C>,
      MessagePortMain
    >,
  ): Unsubscribe;
  onConnectOnce<C extends keyof MainPorts<S> & string>(
    channel: C,
    listener: ConnectHandler<
      MainPorts<S>,
      C,
      MainConnectContext<C>,
      MessagePortMain
    >,
  ): Unsubscribe;
  broadcast<C extends keyof RendererCommonEvents<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonEvents<S>[C]>
  ): void;
  scope<Name extends ScopeName<S>>(...args: ScopeArgs<S, Name>): ScopeHandle<S>;
  dispose(): void;
}

export interface PreloadServiceOptions extends IpcServiceBaseOptions {
  /** Optional `ipcRenderer` override for tests. Defaults to Electron's `ipcRenderer`. */
  readonly ipcRenderer?: IpcRendererLike;
}

export type PreloadCallHandle<
  S,
  SelfRole extends RendererRole<S> | never = never,
> = {
  invoke<C extends keyof MainRequests<S> & string>(
    channel: C,
    ...args: FnParams<MainRequests<S>[C]>
  ): Promise<FnReturn<MainRequests<S>[C]>>;
  connect<C extends keyof MainPorts<S> & string>(
    channel: C,
    ...args: PortInitParams<MainPorts<S>[C]>
  ): Promise<RendererMessagePort>;
  to<R extends TargetableRole<S, SelfRole>>(
    ...args: RoleTargetArgs<S, R>
  ): RoleTargetHandle<S, R, RendererMessagePort>;
  to(target: WebContentsTarget): DirectTargetHandle<S, RendererMessagePort>;
  with(options: CallOptions): PreloadCallHandle<S, SelfRole>;
};

type PreloadHandledRequests<S, SelfRole extends RendererRole<S> | never> = [
  SelfRole,
] extends [never]
  ? RendererCommonRequests<S>
  : SelfRole extends RendererRole<S>
    ? RoleEndpointRequests<S, SelfRole>
    : RendererCommonRequests<S>;

type PreloadHandledEvents<S, SelfRole extends RendererRole<S> | never> = [
  SelfRole,
] extends [never]
  ? RendererCommonEvents<S>
  : SelfRole extends RendererRole<S>
    ? RoleEndpointEvents<S, SelfRole>
    : RendererCommonEvents<S>;

type PreloadHandledPorts<S, SelfRole extends RendererRole<S> | never> = [
  SelfRole,
] extends [never]
  ? RendererCommonPorts<S>
  : SelfRole extends RendererRole<S>
    ? RoleEndpointPorts<S, SelfRole>
    : RendererCommonPorts<S>;

export interface PreloadService<
  S,
  SelfRole extends RendererRole<S> | never = never,
> extends PreloadCallHandle<S, SelfRole> {
  send<C extends keyof MainEvents<S> & string>(
    channel: C,
    ...args: FnParams<MainEvents<S>[C]>
  ): void;
  handle<C extends keyof PreloadHandledRequests<S, SelfRole> & string>(
    channel: C,
    listener: RequestHandler<
      PreloadHandledRequests<S, SelfRole>,
      C,
      RendererRequestContext<C>
    >,
  ): Unsubscribe;
  handleOnce<C extends keyof PreloadHandledRequests<S, SelfRole> & string>(
    channel: C,
    listener: RequestHandler<
      PreloadHandledRequests<S, SelfRole>,
      C,
      RendererRequestContext<C>
    >,
  ): Unsubscribe;
  on<C extends keyof PreloadHandledEvents<S, SelfRole> & string>(
    channel: C,
    listener: EventListener<
      PreloadHandledEvents<S, SelfRole>,
      C,
      RendererEventContext<C, S>
    >,
  ): Unsubscribe;
  once<C extends keyof PreloadHandledEvents<S, SelfRole> & string>(
    channel: C,
    listener: EventListener<
      PreloadHandledEvents<S, SelfRole>,
      C,
      RendererEventContext<C, S>
    >,
  ): Unsubscribe;
  onConnect<C extends keyof PreloadHandledPorts<S, SelfRole> & string>(
    channel: C,
    listener: ConnectHandler<
      PreloadHandledPorts<S, SelfRole>,
      C,
      RendererConnectContext<C>,
      RendererMessagePort
    >,
  ): Unsubscribe;
  onConnectOnce<C extends keyof PreloadHandledPorts<S, SelfRole> & string>(
    channel: C,
    listener: ConnectHandler<
      PreloadHandledPorts<S, SelfRole>,
      C,
      RendererConnectContext<C>,
      RendererMessagePort
    >,
  ): Unsubscribe;
  broadcast<C extends keyof RendererCommonEvents<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonEvents<S>[C]>
  ): void;
  scope<Name extends ScopeName<S>>(...args: ScopeArgs<S, Name>): ScopeHandle<S>;
  dispose(): void;
}
