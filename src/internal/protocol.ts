import {
  IpcError,
  IpcErrorCode,
  IpcRemoteError,
  type SerializedIpcError,
} from './errors.js';
import type { AnyBroadcastScopeValue, IpcSource } from './types.js';

export const IPC_PROTOCOL_VERSION = 2 as const;
export const DEFAULT_NAMESPACE = 'default';

const NAMESPACE_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export function assertNamespace(namespace: string): string {
  if (typeof namespace !== 'string' || !NAMESPACE_RE.test(namespace)) {
    throw new IpcError(
      IpcErrorCode.ProtocolError,
      'namespace must be a non-empty string of 1..64 letters, digits, dots, underscores, or hyphens',
    );
  }
  return namespace;
}

export function buildChannelPrefix(namespace = DEFAULT_NAMESPACE): string {
  return `@sovea/ipc:${assertNamespace(namespace)}:`;
}

export function mainRequestChannel(prefix: string, channel: string): string {
  return `${prefix}main:req:${channel}`;
}

export function mainEventChannel(prefix: string, channel: string): string {
  return `${prefix}main:evt:${channel}`;
}

export function mainPortChannel(prefix: string, channel: string): string {
  return `${prefix}main:port:${channel}`;
}

export function rendererRequestChannel(
  prefix: string,
  channel: string,
): string {
  return `${prefix}renderer:req:${channel}`;
}

export function rendererEventChannel(prefix: string, channel: string): string {
  return `${prefix}renderer:evt:${channel}`;
}

export function rendererPortChannel(prefix: string, channel: string): string {
  return `${prefix}renderer:port:${channel}`;
}

export type SystemChannelKind =
  | 'invoke-to'
  | 'send-to'
  | 'reply-to'
  | 'broadcast'
  | 'connect-to'
  | 'port-accept';

export function systemChannel(prefix: string, kind: SystemChannelKind): string {
  return `${prefix}sys:${kind}`;
}

export type IpcResponse<T = unknown> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SerializedIpcError };

export type RouteTargetWire =
  | {
      readonly kind: 'role';
      readonly role: string | number;
      readonly hasKey: boolean;
      readonly key?: unknown;
    }
  | {
      readonly kind: 'webContentsId';
      readonly webContentsId: number;
    };

export type ScopeWire =
  | { readonly name: 'all'; readonly hasValue: false }
  | {
      readonly name: string;
      readonly hasValue: boolean;
      readonly value?: unknown;
    };

export interface RoutedInvokePayload {
  readonly requestId: string;
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly channel: string;
  readonly target: RouteTargetWire;
  readonly args: readonly unknown[];
  readonly timeout: number;
}

export interface RoutedSendPayload {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly channel: string;
  readonly target: RouteTargetWire;
  readonly args: readonly unknown[];
}

export interface RoutedBroadcastPayload {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly channel: string;
  readonly scope: ScopeWire;
  readonly args: readonly unknown[];
}

export interface RoutedRequestMetadata {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly kind: 'request';
  readonly requestId: string;
  readonly source: IpcSource;
  readonly timeout: number;
}

export type WireEventDelivery =
  | { readonly kind: 'direct' }
  | { readonly kind: 'broadcast'; readonly scope: AnyBroadcastScopeValue };

export interface RoutedEventMetadata {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly kind: 'event';
  readonly source: IpcSource;
  readonly delivery: WireEventDelivery;
}

export interface RoutedReplyMessage {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly response: IpcResponse;
}

export interface MainConnectPayload {
  readonly timeout?: number;
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly connectionId: string;
  readonly args: readonly unknown[];
}

export interface RoutedConnectPayload {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly connectionId: string;
  readonly channel: string;
  readonly target: RouteTargetWire;
  readonly args: readonly unknown[];
  readonly timeout: number;
}

export interface IncomingPortConnectPayload {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly connectionId: string;
  readonly source: IpcSource;
  readonly args: readonly unknown[];
  readonly timeout: number;
}

export interface PortAcceptPayload {
  readonly version: typeof IPC_PROTOCOL_VERSION;
  readonly connectionId: string;
}

export function successResponse<T>(value: T): IpcResponse<T> {
  return { ok: true, value };
}

export function errorResponse(error: SerializedIpcError): IpcResponse<never> {
  return { error, ok: false };
}

export function toPublicScope(scope: ScopeWire): AnyBroadcastScopeValue {
  if (scope.name === 'all' || !scope.hasValue) {
    return { name: scope.name };
  }
  return { name: scope.name, value: scope.value };
}

export function isIpcResponse(value: unknown): value is IpcResponse {
  if (!value || typeof value !== 'object' || !('ok' in value)) {
    return false;
  }
  if (value.ok === true) {
    return 'value' in value;
  }
  if (value.ok !== false || !('error' in value)) {
    return false;
  }
  const error = value.error;
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    'name' in error &&
    typeof error.name === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

export function unwrapResponse<T>(
  response: unknown,
  options?: { channel?: string; requestId?: string },
): T {
  if (!isIpcResponse(response)) {
    throw new IpcError(
      IpcErrorCode.ProtocolError,
      'Received an invalid IPC response',
      options,
    );
  }
  if (response.ok) {
    return response.value as T;
  }
  throw new IpcRemoteError(response.error, options);
}

export function isIpcSource(value: unknown): value is IpcSource {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }
  if (value.kind === 'main') {
    return true;
  }
  return (
    value.kind === 'renderer' &&
    'webContentsId' in value &&
    typeof value.webContentsId === 'number' &&
    Number.isInteger(value.webContentsId) &&
    value.webContentsId >= 0
  );
}

export function isRouteTargetWire(value: unknown): value is RouteTargetWire {
  if (!value || typeof value !== 'object' || !('kind' in value)) {
    return false;
  }
  if (value.kind === 'webContentsId') {
    return (
      'webContentsId' in value &&
      typeof value.webContentsId === 'number' &&
      Number.isInteger(value.webContentsId) &&
      value.webContentsId >= 0
    );
  }
  if (value.kind === 'role') {
    return (
      'role' in value &&
      (typeof value.role === 'string' || typeof value.role === 'number') &&
      'hasKey' in value &&
      typeof value.hasKey === 'boolean'
    );
  }
  return false;
}

export function isScopeWire(value: unknown): value is ScopeWire {
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (
    !('name' in value) ||
    typeof value.name !== 'string' ||
    value.name.length === 0
  ) {
    return false;
  }
  if (!('hasValue' in value) || typeof value.hasValue !== 'boolean') {
    return false;
  }
  if (value.name === 'all' && value.hasValue) {
    return false;
  }
  return true;
}

export function isRequestMetadata(
  value: unknown,
): value is RoutedRequestMetadata {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === IPC_PROTOCOL_VERSION &&
    'kind' in value &&
    value.kind === 'request' &&
    'requestId' in value &&
    typeof value.requestId === 'string' &&
    value.requestId.length > 0 &&
    'timeout' in value &&
    typeof value.timeout === 'number' &&
    Number.isFinite(value.timeout) &&
    value.timeout >= 0 &&
    'source' in value &&
    isIpcSource(value.source)
  );
}

export function isEventMetadata(value: unknown): value is RoutedEventMetadata {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== IPC_PROTOCOL_VERSION ||
    !('kind' in value) ||
    value.kind !== 'event' ||
    !('source' in value) ||
    !isIpcSource(value.source) ||
    !('delivery' in value) ||
    !value.delivery ||
    typeof value.delivery !== 'object' ||
    !('kind' in value.delivery)
  ) {
    return false;
  }
  if (value.delivery.kind === 'direct') {
    return true;
  }
  if (
    value.delivery.kind === 'broadcast' &&
    'scope' in value.delivery &&
    value.delivery.scope &&
    typeof value.delivery.scope === 'object' &&
    'name' in value.delivery.scope &&
    typeof value.delivery.scope.name === 'string' &&
    value.delivery.scope.name.length > 0
  ) {
    return true;
  }
  return false;
}

export function isReplyMessage(value: unknown): value is RoutedReplyMessage {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === IPC_PROTOCOL_VERSION &&
    'requestId' in value &&
    typeof value.requestId === 'string' &&
    'response' in value &&
    isIpcResponse(value.response)
  );
}

export function isMainConnectPayload(
  value: unknown,
): value is MainConnectPayload {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === IPC_PROTOCOL_VERSION &&
    'connectionId' in value &&
    typeof value.connectionId === 'string' &&
    value.connectionId.length > 0 &&
    'args' in value &&
    Array.isArray(value.args)
  );
}

export function isIncomingPortConnectPayload(
  value: unknown,
): value is IncomingPortConnectPayload {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === IPC_PROTOCOL_VERSION &&
    'connectionId' in value &&
    typeof value.connectionId === 'string' &&
    value.connectionId.length > 0 &&
    'source' in value &&
    isIpcSource(value.source) &&
    'args' in value &&
    Array.isArray(value.args) &&
    'timeout' in value &&
    typeof value.timeout === 'number' &&
    Number.isFinite(value.timeout) &&
    value.timeout >= 0
  );
}

export function isPortAcceptPayload(
  value: unknown,
): value is PortAcceptPayload {
  return (
    !!value &&
    typeof value === 'object' &&
    'version' in value &&
    value.version === IPC_PROTOCOL_VERSION &&
    'connectionId' in value &&
    typeof value.connectionId === 'string' &&
    value.connectionId.length > 0
  );
}

export function isCallId(
  payload: unknown,
): payload is { version: typeof IPC_PROTOCOL_VERSION; requestId: string } {
  return (
    !!payload &&
    typeof payload === 'object' &&
    'version' in payload &&
    payload.version === IPC_PROTOCOL_VERSION &&
    'requestId' in payload &&
    typeof payload.requestId === 'string' &&
    payload.requestId.length > 0
  );
}

export function mainCancelChannel(prefix: string) {
  return `${prefix}main:cancel`;
}
export function rendererCancelChannel(prefix: string) {
  return `${prefix}renderer:cancel`;
}

export function callTimeout(value: object): number {
  if (!('timeout' in value)) return 0;
  if (
    typeof value.timeout !== 'number' ||
    !Number.isFinite(value.timeout) ||
    value.timeout < 0
  ) {
    throw new IpcError(IpcErrorCode.ProtocolError, 'Invalid IPC timeout');
  }
  return value.timeout;
}
