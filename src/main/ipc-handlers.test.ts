import assert from 'node:assert/strict';
import Module from 'node:module';

import { INVOKE_CHANNELS } from '../ipc-channels';

type ModuleWithMutableLoad = typeof Module & {
	_load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
};

// Loads the real handler modules; only Electron, native addons and modules with import-time
// Electron side effects are faked, because nothing here calls a handler.
const noop = (): void => {};
const fakes: Record<string, unknown> = {
	electron: {
		app: { getPath: () => '/tmp', isPackaged: false },
		BrowserWindow: class {},
		dialog: {},
		ipcMain: { handle: noop, on: noop },
		net: {},
		session: {},
	},
	usb: { getDeviceList: (): unknown[] => [], usb: {} },
	serialport: { SerialPort: { list: async (): Promise<unknown[]> => [] } },
	'bonjour-service': class {},
	'@novu/js': { Novu: class {} },
	'./log': { logger: { debug: noop, error: noop, info: noop, warn: noop } },
	'./window': { getMainWindow: (): null => null },
	'./translations': { t: (key: string) => key },
	'./rxdb-storage': {
		getFilesystemNodeBasePath: () => '/tmp/fs',
		getLegacySqliteBasePath: () => '/tmp/legacy',
		getSqliteBasePath: () => '/tmp/sqlite',
	},
};

const mutableModule = Module as ModuleWithMutableLoad;
const originalLoad = mutableModule._load;
mutableModule._load = function patchedLoad(
	request: string,
	parent: NodeModule | null,
	isMain: boolean
) {
	if (request in fakes) return fakes[request];
	return originalLoad.call(this, request, parent, isMain);
};

let registerIpcHandlers: typeof import('./ipc-handlers').registerIpcHandlers;
try {
	// eslint-disable-next-line @typescript-eslint/no-require-imports -- fakes must be installed before the handler modules load
	({ registerIpcHandlers } = require('./ipc-handlers') as typeof import('./ipc-handlers'));
} finally {
	mutableModule._load = originalLoad;
}

const handled: string[] = [];
registerIpcHandlers({
	handle(channel: string, handler: unknown) {
		assert.equal(typeof handler, 'function', `${channel} must register a function`);
		handled.push(channel);
	},
} as never);

assert.equal(new Set(handled).size, handled.length, 'no invoke channel is registered twice');
assert.deepEqual(
	[...handled].sort(),
	[...INVOKE_CHANNELS].sort(),
	'main registers exactly the invoke channels the preload allows'
);

console.log('ipc-handlers tests passed');
