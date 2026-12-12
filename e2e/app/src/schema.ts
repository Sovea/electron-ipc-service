export const rendererIds = ['main', 'sub', 'other'] as const;
export const ipcNamespace = 'e2e';

export type RendererId = (typeof rendererIds)[number];

export interface E2ESchema {
  main: {
    requests: {
      echoMain: (value: string) => string;
      asyncMain: (value: number) => Promise<number>;
      throwMain: (message: string) => never;
      waitMain: () => Promise<string>;
      onceMain: (value: string) => string;
      removableMain: (value: string) => string;
      sameChannel: (value: string) => string;
    };
    events: {
      mainEvent: (value: string) => void;
      mainOnceEvent: (value: string) => void;
      sameChannel: (value: string) => void;
      throwMainEvent: () => void;
    };
    ports: {
      mainStream: {
        init: (session: string) => void;
        server: {
          requests: {
            echo: (value: string) => string;
            sumBuffer: (buf: ArrayBuffer) => number;
          };
          events: {
            ping: (n: number) => void;
          };
        };
        client: {
          requests: {
            checkClient: (tag: string) => string;
          };
          events: {
            token: (chunk: string) => void;
          };
        };
      };
      rejectMainPort: {
        init: (reason: string) => void;
      };
    };
  };
  renderer: {
    requests: {
      common: (value: string) => string;
    };
    events: {
      commonMessage: (value: string) => void;
    };
  };
  renderers: {
    main: {
      key: string;
      requests: {
        duplicate: (value: string) => string;
        mainOnly: () => string;
      };
    };
    sub: {
      key: string;
      requests: {
        duplicate: (value: number) => number;
        subOnly: (enabled: boolean) => boolean;
        throwRenderer: (message: string) => never;
        unserializable: () => unknown;
        waitRenderer: () => Promise<string>;
        outOfOrder: (index: number, delay: number) => { index: number };
      };
      events: {
        receiveMessage: (value: string) => void;
        receiveOnceMessage: (value: string) => void;
        throwRendererEvent: () => void;
        unsubscribedMessage: (value: string) => void;
      };
      ports: {
        peerStream: {
          init: (label: string) => void;
          server: {
            requests: {
              waitPort: () => Promise<void>;
              doubleBytes: (buf: ArrayBuffer) => ArrayBuffer;
            };
            events: {
              frame: (buf: ArrayBuffer) => void;
            };
          };
          client: {
            events: {
              ack: (len: number) => void;
            };
          };
        };
        rejectRendererPort: {
          init: (reason: string) => void;
        };
        hangPort: Record<string, never>;
      };
    };
    other: {
      key: string;
      requests: {
        duplicate: (value: boolean) => boolean;
        otherOnly: (name: string) => string;
      };
    };
  };
  scopes: {
    workspace: string;
    renderer: RendererId;
    withMissingTarget: string;
  };
}

export type DriverEvent = {
  kind: 'handle' | 'receive' | 'wire' | 'abort';
  channel: string;
  data?: unknown;
  sourceId?: number;
  sourceKind?: 'main' | 'renderer';
  deliveryKind?: 'broadcast';
  scope?: unknown;
};

export type DriverError = {
  name: string;
  message: string;
  code?: string;
  remoteCode?: string;
};

export type TargetSpec =
  | { role: RendererId; key?: string }
  | { webContentsId: number };

export type TargetCallOptions = {
  data?: unknown[];
  timeout?: number;
  target: TargetSpec;
};

export type ScopeSpec =
  | { name: 'all' }
  | { name: 'workspace'; value: string }
  | { name: 'renderer'; value: RendererId }
  | { name: 'withMissingTarget'; value: string };

export type BroadcastCallOptions = {
  data?: unknown[];
  scope?: ScopeSpec;
};

export interface E2EDriver {
  readonly ready: true;
  readonly rendererId: RendererId;
  invokeMain(
    channel: string,
    data?: unknown[],
    timeout?: number,
  ): Promise<unknown>;
  invokeMainError(
    channel: string,
    data?: unknown[],
    timeout?: number,
  ): Promise<DriverError>;
  sendMain(channel: string, data?: unknown[]): void;
  invokeTo(channel: string, options: TargetCallOptions): Promise<unknown>;
  invokeToError(
    channel: string,
    options: TargetCallOptions,
  ): Promise<DriverError>;
  forgeReply(requestId: string, value: unknown): void;
  sendTo(channel: string, options: Omit<TargetCallOptions, 'timeout'>): void;
  broadcast(channel: string, options: BroadcastCallOptions): void;
  getEvents(): DriverEvent[];
  clearEvents(): void;
  control<T>(command: string, payload?: unknown): Promise<T>;
  localControl<T>(command: string, payload?: unknown): T | Promise<T>;
}
