import electron from 'electron';
import { PreloadIpcServiceImpl } from './internal/preload-service.js';
import type {
  IpcRendererLike,
  PreloadService,
  PreloadServiceOptions,
  RendererRole,
  ValidateIpcSchema,
} from './internal/types.js';

declare const MISSING_RENDERER_ROLE: unique symbol;
type MissingRendererRole = typeof MISSING_RENDERER_ROLE;

type DefaultPreloadRole<S> = [RendererRole<S>] extends [never]
  ? never
  : MissingRendererRole;

type PreloadServiceArgs<S, R> = [R] extends [never]
  ? [options?: PreloadServiceOptions]
  : [R] extends [MissingRendererRole]
    ? [
        options: {
          readonly __specifyRendererRole__: RendererRole<S>;
        },
      ]
    : [options?: PreloadServiceOptions];

function getDefaultIpcRenderer(): IpcRendererLike | undefined {
  if (electron && typeof electron === 'object' && 'ipcRenderer' in electron) {
    return electron.ipcRenderer as unknown as IpcRendererLike;
  }
  return undefined;
}

export function createService<
  S extends ValidateIpcSchema<S>,
  R extends RendererRole<S> | MissingRendererRole = DefaultPreloadRole<S>,
>(
  ...args: PreloadServiceArgs<S, R>
): PreloadService<S, Extract<R, RendererRole<S>>> {
  return new PreloadIpcServiceImpl(
    args[0] as PreloadServiceOptions | undefined,
    getDefaultIpcRenderer(),
  ) as unknown as PreloadService<S, Extract<R, RendererRole<S>>>;
}

export type {
  ConnectHandler,
  IpcRendererLike,
  PreloadCallHandle,
  PreloadService,
  PreloadServiceOptions,
  RendererConnectContext,
  RendererEventContext,
  RendererEventDelivery,
  RendererMessagePort,
  RendererRequestContext,
} from './internal/types.js';
