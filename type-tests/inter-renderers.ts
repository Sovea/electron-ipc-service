import { createService as createMainService } from '@sovea/electron-ipc-service/main';
import { createService as createPreloadService } from '@sovea/electron-ipc-service/preload';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B
  ? 1
  : 2
  ? true
  : false;

type Expect<T extends true> = T;

interface AppSchema {
  main: {
    requests: {
      mainRequest: (value: string) => number;
    };
    events: {
      mainEvent: (value: string) => void;
    };
  };
  renderer: {
    requests: {
      ping: () => 'pong';
    };
    events: {
      commonNotice: (value: string) => void;
      refreshAll: () => void;
    };
    ports: {
      commonStream: {
        init: (channelId: string) => void;
        server: {
          events: {
            chunk: (data: ArrayBuffer) => void;
          };
        };
      };
    };
  };
  renderers: {
    // Singleton role (no key)
    settings: {
      requests: {
        getInfo: (value: string) => 'settings-result';
        settingsOnly: () => boolean;
      };
      events: {
        settingsNotice: (value: string) => void;
      };
    };
    // Keyed multi-instance role (string key)
    editor: {
      key: string;
      requests: {
        getInfo: (value: number) => 'editor-result';
        editorOnly: (enabled: boolean) => number;
      };
      events: {
        editorNotice: (value: number) => void;
      };
      ports: {
        canvasFrames: {
          init: (fps: number) => void;
          server: {
            requests: {
              getStats: () => { dropped: number };
            };
            events: {
              frame: (buffer: ArrayBuffer) => void;
            };
          };
          client: {
            events: {
              ack: (seq: number) => void;
            };
          };
        };
      };
    };
    // Keyed multi-instance role (object key)
    preview: {
      key: { projectId: string; tabId: number };
      requests: {
        getInfo: (value: boolean) => Promise<'preview-result'>;
      };
      events: {
        previewReload: () => void;
      };
    };
  };
  scopes: {
    project: string;
    role: 'settings' | 'editor' | 'preview';
    // biome-ignore lint/suspicious/noConfusingVoidType: intentionally verifying void valueless scope support
    focused: void;
  };
}

// Main service with object-map resolvers
const main = createMainService<AppSchema>({
  resolveScope: {
    all: (ctx) => {
      ctx.channel satisfies 'commonNotice' | 'refreshAll';
      ctx.scope satisfies { readonly name: 'all' };
      return [];
    },
    focused: (ctx) => {
      ctx.scope satisfies { readonly name: 'focused' };
      return [];
    },
    project: (projectId, ctx) => {
      projectId satisfies string;
      ctx.scope satisfies { readonly name: 'project'; readonly value: string };
      return [];
    },
    role: (role, ctx) => {
      role satisfies 'settings' | 'editor' | 'preview';
      ctx.scope satisfies {
        readonly name: 'role';
        readonly value: 'settings' | 'editor' | 'preview';
      };
      return [];
    },
  },
  resolveTarget: {
    editor: (docId) => {
      docId satisfies string;
      return 2;
    },
    preview: ({ projectId, tabId }) => {
      projectId satisfies string;
      tabId satisfies number;
      return 3;
    },
    settings: () => 1,
  },
});

// Function-form resolvers also work
const mainWithFnResolvers = createMainService<AppSchema>({
  resolveScope: (ctx) => {
    if (ctx.scope.name === 'project') {
      ctx.scope.value satisfies string;
    } else if (ctx.scope.name === 'focused') {
      ctx.scope satisfies { readonly name: 'focused' };
    }
    return [];
  },
  resolveTarget: (role, key?) => {
    if (role === 'editor') {
      key satisfies string | undefined;
    }
    return 1;
  },
});
void mainWithFnResolvers;

// Main -> Renderer invocations (singleton, keyed string, keyed object, webContentsId)
const settingsInfo = main.to('settings').invoke('getInfo', 'a');
export type MainSettingsInfo = Expect<
  Equal<typeof settingsInfo, Promise<'settings-result'>>
>;

const editorInfo = main.to('editor', 'doc-1').invoke('getInfo', 42);
export type MainEditorInfo = Expect<
  Equal<typeof editorInfo, Promise<'editor-result'>>
>;

const previewInfo = main
  .to('preview', { projectId: 'p1', tabId: 1 })
  .invoke('getInfo', true);
export type MainPreviewInfo = Expect<
  Equal<typeof previewInfo, Promise<'preview-result'>>
>;

const directCommon = main.to({ webContentsId: 9 }).invoke('ping');
export type DirectCommon = Expect<Equal<typeof directCommon, Promise<'pong'>>>;

const directSpecific = main.to({ webContentsId: 9 }).invoke('getInfo', 'any');
export type DirectSpecific = Expect<
  Equal<typeof directSpecific, Promise<unknown>>
>;

// Main -> Renderer events and scoped broadcasts
main.to('settings').send('settingsNotice', 'hi');
main.to('editor', 'doc-1').send('editorNotice', 7);
main.to('preview', { projectId: 'p1', tabId: 1 }).send('previewReload');
main.to({ webContentsId: 9 }).send('commonNotice', 'direct-common');
main.broadcast('commonNotice', 'all');
main.broadcast('refreshAll');
main.scope('all').broadcast('refreshAll');
main.scope('project', 'p1').broadcast('commonNotice', 'proj');
main.scope('role', 'editor').broadcast('commonNotice', 'editors');
main.scope('focused').broadcast('refreshAll');

// @ts-expect-error singleton role does not take a key
main.to('settings', 'unexpected');

// @ts-expect-error keyed role requires key
main.to('editor');

// @ts-expect-error wrong key type
main.to('editor', 123);

// @ts-expect-error void scope does not take value
main.scope('focused', 'nope');

// @ts-expect-error valued scope requires value
main.scope('project');

// @ts-expect-error unknown scope name
main.scope('missing', 'x');

// @ts-expect-error only common renderer events can be broadcast
main.broadcast('editorNotice', 1);

// Preload: must specify role when schema defines renderers
// @ts-expect-error role type argument is required for multi-renderer schema
createPreloadService<AppSchema>();

const settingsService = createPreloadService<AppSchema, 'settings'>();
const editorService = createPreloadService<AppSchema, 'editor'>();

// Singleton self-role cannot target itself
// @ts-expect-error singleton settings cannot route to itself
settingsService.to('settings');

// Keyed role CAN target another instance of the same role!
const peerEditorInfo = editorService.to('editor', 'doc-2').invoke('getInfo', 7);
export type PeerEditorInfo = Expect<
  Equal<typeof peerEditorInfo, Promise<'editor-result'>>
>;

// Cross-role calls keep exact types
const fromSettingsToEditor = settingsService
  .to('editor', 'doc-1')
  .with({ timeout: 500 })
  .invoke('editorOnly', true);
export type FromSettingsToEditor = Expect<
  Equal<typeof fromSettingsToEditor, Promise<number>>
>;

// Preload listener context narrows source & delivery scope
editorService.on('commonNotice', (ctx, value) => {
  value satisfies string;
  if (ctx.source.kind === 'main') {
    ctx.source satisfies { readonly kind: 'main' };
  } else {
    ctx.source.webContentsId satisfies number;
  }
  if (ctx.delivery.kind === 'broadcast') {
    if (ctx.delivery.scope.name === 'project') {
      ctx.delivery.scope.value satisfies string;
    } else if (ctx.delivery.scope.name === 'role') {
      ctx.delivery.scope.value satisfies 'settings' | 'editor' | 'preview';
    } else if (ctx.delivery.scope.name === 'focused') {
      ctx.delivery.scope satisfies { readonly name: 'focused' };
    } else {
      ctx.delivery.scope satisfies { readonly name: 'all' };
    }
  } else {
    ctx.delivery satisfies { readonly kind: 'direct' };
  }
});

editorService.handle('editorOnly', (ctx, enabled) => {
  ctx.channel satisfies 'editorOnly';
  return enabled ? 1 : 0;
});

// @ts-expect-error editor cannot handle settings-only request
editorService.handle('settingsOnly', () => true);

// Numeric + string mixed renderer roles work
interface MixedRoleSchema {
  renderer: {
    requests: { health: () => 'ok' };
  };
  renderers: {
    main: {
      requests: { mainTask: () => string };
    };
    1: {
      requests: { workerTask: (n: number) => number };
    };
  };
}

const mixedMain = createMainService<MixedRoleSchema>({
  resolveTarget: {
    1: () => 2,
    main: () => 1,
  },
});
const workerRes = mixedMain.to(1).invoke('workerTask', 5);
export type WorkerRes = Expect<Equal<typeof workerRes, Promise<number>>>;

const mixedPreloadMain = createPreloadService<MixedRoleSchema, 'main'>();
const workerRes2 = mixedPreloadMain.to(1).invoke('workerTask', 10);
export type WorkerRes2 = Expect<Equal<typeof workerRes2, Promise<number>>>;

// Common-vs-specific channel conflict guard
interface ConflictingSchema {
  renderer: {
    events: {
      clash: (value: string) => void;
    };
  };
  renderers: {
    sub: {
      events: {
        clash: (value: number) => void;
      };
    };
  };
}

// @ts-expect-error common renderer event cannot be redeclared on a specific role
createMainService<ConflictingSchema>({
  resolveTarget: { sub: () => 1 },
});

// @ts-expect-error common renderer event cannot be redeclared on a specific role
createPreloadService<ConflictingSchema, 'sub'>();

// Multi-renderer port connect / onConnect typing
const mainToEditorPort = main.to('editor', 'doc-1').connect('canvasFrames', 60);
const mainToDirectCommonPort = main
  .to({ webContentsId: 9 })
  .connect('commonStream', 'ch-1');
const mainToDirectSpecificPort = main
  .to({ webContentsId: 9 })
  .connect('canvasFrames', 60);
void mainToEditorPort;
void mainToDirectCommonPort;
void mainToDirectSpecificPort;

const peerEditorPort = editorService
  .to('editor', 'doc-2')
  .connect('canvasFrames', 120);
const settingsToEditorPort = settingsService
  .to('editor', 'doc-1')
  .with({ timeout: 500 })
  .connect('canvasFrames', 30);
void peerEditorPort;
void settingsToEditorPort;

editorService.onConnect('canvasFrames', (ctx, _port, fps) => {
  ctx.channel satisfies 'canvasFrames';
  fps satisfies number;
});
editorService.onConnect('commonStream', (ctx, _port, channelId) => {
  ctx.channel satisfies 'commonStream';
  channelId satisfies string;
});

// @ts-expect-error settings cannot listen for editor-only port
settingsService.onConnect('canvasFrames', () => {});

// @ts-expect-error wrong init arg type for canvasFrames
settingsService.to('editor', 'doc-1').connect('canvasFrames', '60fps');

interface ConflictingPortSchema {
  renderer: {
    ports: {
      sharedPort: {
        init: (id: string) => void;
      };
    };
  };
  renderers: {
    sub: {
      ports: {
        sharedPort: {
          init: (id: number) => void;
        };
      };
    };
  };
}

// @ts-expect-error common renderer port cannot be redeclared on a specific role
createMainService<ConflictingPortSchema>({
  resolveTarget: { sub: () => 1 },
});

// @ts-expect-error common renderer port cannot be redeclared on a specific role
createPreloadService<ConflictingPortSchema, 'sub'>();
