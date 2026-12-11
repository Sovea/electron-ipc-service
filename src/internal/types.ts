import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  IpcRendererEvent,
} from 'electron';
import type { IpcError } from './errors.js';

export type Promisable<T> = T | PromiseLike<T>;

export type AnyFn = (...args: never[]) => unknown;

type FnParams<T> = T extends (...args: infer P) => unknown ? P : never;
type FnReturn<T> = T extends (...args: never[]) => infer R ? Awaited<R> : never;

export type EmptyMap = Record<never, never>;

export type Unsubscribe = () => void;

// biome-ignore lint/suspicious/noConfusingVoidType: intentionally matches both void and undefined scope declarations
type IsVoidLike<T> = [T] extends [void] ? true : false;

type NormalizeFnMap<T> = [T] extends [never]
  ? EmptyMap
  : T extends object
    ? { [K in keyof T]: Extract<T[K], AnyFn> }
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

export type MainRequests<S> = EndpointRequestsOf<SafeProp<S, 'main'>>;
export type MainEvents<S> = EndpointEventsOf<SafeProp<S, 'main'>>;
export type RendererCommonRequests<S> = EndpointRequestsOf<
  SafeProp<S, 'renderer'>
>;
export type RendererCommonEvents<S> = EndpointEventsOf<SafeProp<S, 'renderer'>>;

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

type MergeFnMaps<A extends object, B extends object> = {
  [K in keyof A | keyof B]: K extends keyof B
    ? Extract<B[K], AnyFn>
    : K extends keyof A
      ? Extract<A[K], AnyFn>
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

export type CommonChannelConflicts<S> =
  | (keyof RendererCommonRequests<S> & AllSpecificRequestKeys<S>)
  | (keyof RendererCommonEvents<S> & AllSpecificEventKeys<S>);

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

type ValidateEndpoint<T> = {
  [K in keyof T]: K extends 'requests' | 'events'
    ? T[K] extends undefined
      ? undefined
      : NonNullable<T[K]> extends object
        ? ValidateFnMap<NonNullable<T[K]>>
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
 * Optional reference shape for documenting IPC schemas.
 * User schemas do not need to `extends IpcSchema`; plain `interface` and `type` declarations work directly.
 */
export interface IpcSchema {
  readonly main?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
  };
  readonly renderer?: {
    readonly requests?: Record<string, AnyFn>;
    readonly events?: Record<string, AnyFn>;
  };
  readonly renderers?: Record<
    string | number,
    {
      readonly key?: unknown;
      readonly requests?: Record<string, AnyFn>;
      readonly events?: Record<string, AnyFn>;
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
  K extends 'request' | 'event',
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
>;

export type MainEventContext<C extends string = string> = IpcContextBase<
  'event',
  RendererIpcSource,
  IpcMainEvent,
  C
>;

export type RendererRequestContext<C extends string = string> = IpcContextBase<
  'request',
  IpcSource,
  IpcRendererEvent,
  C
>;

export type RendererEventContext<
  C extends string = string,
  S = IpcSchema,
> = IpcContextBase<'event', IpcSource, IpcRendererEvent, C> & {
  readonly delivery: RendererEventDelivery<S>;
};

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

export interface RoleTargetHandle<S, R extends RendererRole<S>> {
  invoke<C extends keyof RoleEndpointRequests<S, R> & string>(
    channel: C,
    ...args: FnParams<RoleEndpointRequests<S, R>[C]>
  ): Promise<FnReturn<RoleEndpointRequests<S, R>[C]>>;
  send<C extends keyof RoleEndpointEvents<S, R> & string>(
    channel: C,
    ...args: FnParams<RoleEndpointEvents<S, R>[C]>
  ): void;
  with(options: CallOptions): RoleTargetHandle<S, R>;
}

export interface DirectTargetHandle<S> {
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
  with(options: CallOptions): DirectTargetHandle<S>;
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
  | 'route-request'
  | 'route-event'
  | 'broadcast';

export interface AuthorizeContext {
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
   * Enable renderer-to-renderer routing (`to().invoke` / `to().send`).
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
  ): RoleTargetHandle<S, R>;
  to(target: WebContentsTarget): DirectTargetHandle<S>;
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
  to<R extends TargetableRole<S, SelfRole>>(
    ...args: RoleTargetArgs<S, R>
  ): RoleTargetHandle<S, R>;
  to(target: WebContentsTarget): DirectTargetHandle<S>;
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
  broadcast<C extends keyof RendererCommonEvents<S> & string>(
    channel: C,
    ...args: FnParams<RendererCommonEvents<S>[C]>
  ): void;
  scope<Name extends ScopeName<S>>(...args: ScopeArgs<S, Name>): ScopeHandle<S>;
  dispose(): void;
}
