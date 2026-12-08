import assert from 'node:assert/strict';
import Module from 'node:module';

import { INVOKE_CHANNELS, SEND_CHANNELS } from '../ipc-channels';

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
		net: {},
		session: {},
	},
	usb: { getDeviceList: (): unknown[] => [], usb: {} },
	serialport: { SerialPort: { list: async (): Promise<unknown[]> => [] } },
	'bonjour-service': class {},
	'@novu/js': { Novu: class {} },
	'./log': { logger: { debug: noop, error: noop, info: noop, warn: noop } },
	'./window': { getMainWindow: (): null => null, onWindowColorScheme: noop },
	'./install-id': { resetInstallId: noop },
	'electron-store': class {
		get(): undefined {
			return undefined;
		}
	},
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

// The device choosers register these per BrowserWindow (bluetooth-select.ts, device-select.ts);
// bluetooth-select.test.ts and device-select.test.ts pin them.
const PER_WINDOW_CHANNELS = [
	'bluetooth-device-selected',
	'hid-device-selected',
	'serial-port-selected',
];

const handled: string[] = [];
const listened: string[] = [];
registerIpcHandlers({
	handle(channel: string, handler: unknown) {
		assert.equal(typeof handler, 'function', `${channel} must register a function`);
		handled.push(channel);
	},
	on(channel: string, listener: unknown) {
		assert.equal(typeof listener, 'function', `${channel} must register a function`);
		listened.push(channel);
	},
} as never);

assert.equal(new Set(handled).size, handled.length, 'no invoke channel is registered twice');
assert.deepEqual(
	[...handled].sort(),
	[...INVOKE_CHANNELS].sort(),
	'main registers exactly the invoke channels the preload allows'
);

assert.equal(new Set(listened).size, listened.length, 'no send channel is registered twice');
assert.deepEqual(
	[...listened].sort(),
	SEND_CHANNELS.filter((channel) => !PER_WINDOW_CHANNELS.includes(channel)).sort(),
	'main listens on exactly the send channels the preload allows, less the per-window chooser replies'
);

console.log('ipc-handlers tests passed');
