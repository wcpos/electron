import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';

import { SEND_CHANNELS } from '../ipc-channels';

// ipc-handlers.ts leaves these replies to the chooser (PER_WINDOW); the emits below pin the
// names the chooser listens on, and the preload must allow each of them.
for (const channel of ['bluetooth-device-selected']) {
	assert.ok((SEND_CHANNELS as readonly string[]).includes(channel), `${channel} is a send channel`);
}

type ModuleWithMutableLoad = typeof Module & {
	_load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
};

const fakeIpcMain = new EventEmitter();

const mutableModule = Module as ModuleWithMutableLoad;
const originalLoad = mutableModule._load;
mutableModule._load = function patchedLoad(
	request: string,
	parent: NodeModule | null,
	isMain: boolean
) {
	if (request === 'electron') return { ipcMain: fakeIpcMain };
	if (request === './log') {
		return { logger: { error() {}, info() {}, warn() {}, debug() {} } };
	}
	return originalLoad.call(this, request, parent, isMain);
};

try {
	const { registerBluetoothSelection } =
		require('./bluetooth-select') as typeof import('./bluetooth-select');

	// Fake BrowserWindow: webContents is an EventEmitter with a send() recorder and a
	// main frame showing the app.
	class FakeWebContents extends EventEmitter {
		mainFrame = { id: 'main-frame', url: 'wcpos://-/index.html' };
		sent: { channel: string; payload: unknown }[] = [];
		send(channel: string, payload: unknown) {
			this.sent.push({ channel, payload });
		}
	}
	const makeWindow = () => {
		const webContents = new FakeWebContents();
		const win = new EventEmitter() as EventEmitter & { webContents: FakeWebContents };
		win.webContents = webContents;
		registerBluetoothSelection(win as never);
		return { win, webContents };
	};
	const { win, webContents } = makeWindow();

	const calls: string[][] = [];
	const makeCallback = (label: string) => {
		const received: string[] = [];
		calls.push(received);
		return (deviceId: string) => received.push(`${label}:${deviceId}`);
	};
	const prevented: string[] = [];
	const makeEvent = (label: string) => ({ preventDefault: () => prevented.push(label) });
	const noopEvent = { preventDefault() {} };
	const reply = (
		wc: FakeWebContents,
		id: string,
		senderFrame: unknown = wc.mainFrame,
		sender: unknown = wc
	) => fakeIpcMain.emit('bluetooth-device-selected', { sender, senderFrame }, id);

	// The chooser event fires repeatedly during one session — exactly ONE reply
	// listener must exist regardless of firing count.
	webContents.emit(
		'select-bluetooth-device',
		noopEvent,
		[{ deviceId: 'a', deviceName: 'Printer A' }],
		makeCallback('first')
	);
	webContents.emit(
		'select-bluetooth-device',
		noopEvent,
		[
			{ deviceId: 'a', deviceName: 'Printer A' },
			{ deviceId: 'b', deviceName: 'Printer B' },
		],
		makeCallback('second')
	);
	assert.equal(fakeIpcMain.listenerCount('bluetooth-device-selected'), 1);

	// Candidates are forwarded to the renderer on every firing.
	assert.equal(webContents.sent.length, 2);
	assert.deepEqual(webContents.sent[1], {
		channel: 'bluetooth-devices',
		payload: [
			{ id: 'a', name: 'Printer A' },
			{ id: 'b', name: 'Printer B' },
		],
	});

	// A reply invokes ONLY the latest callback, exactly once.
	reply(webContents, 'b');
	assert.deepEqual(calls[0], []);
	assert.deepEqual(calls[1], ['second:b']);

	// A second reply with no pending chooser is dropped, not crashed.
	reply(webContents, 'b');
	assert.deepEqual(calls[1], ['second:b']);

	// Replies from another window's webContents are ignored.
	webContents.emit(
		'select-bluetooth-device',
		noopEvent,
		[{ deviceId: 'c', deviceName: 'Printer C' }],
		makeCallback('third')
	);
	reply(webContents, 'c', webContents.mainFrame, new FakeWebContents());
	assert.deepEqual(calls[2], []);

	// Window close removes the IPC listener entirely.
	win.emit('closed');
	assert.equal(fakeIpcMain.listenerCount('bluetooth-device-selected'), 0);

	// (i) A reply from a frame that is not this window's trusted main frame (a store
	// page in the checkout iframe) is ignored; the main frame's reply still lands.
	{
		const { webContents: wc } = makeWindow();
		wc.emit(
			'select-bluetooth-device',
			noopEvent,
			[{ deviceId: 'd', deviceName: 'Printer D' }],
			makeCallback('subframe')
		);
		const received = calls[calls.length - 1];
		reply(wc, 'd', { id: 'checkout-iframe', url: 'wcpos://-/index.html' });
		assert.deepEqual(received, [], 'a subframe reply must not complete the chooser');
		reply(wc, 'd');
		assert.deepEqual(received, ['subframe:d']);
	}

	// (ii) A cross-document main-frame navigation cancels the pending chooser with ''.
	// In-page route changes and subframe navigations leave it open.
	{
		const { webContents: wc } = makeWindow();
		wc.emit(
			'select-bluetooth-device',
			noopEvent,
			[{ deviceId: 'e', deviceName: 'Printer E' }],
			makeCallback('navigation')
		);
		const received = calls[calls.length - 1];
		wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
		wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
		assert.deepEqual(received, [], 'in-page and subframe navigations keep the chooser open');
		wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
		assert.deepEqual(received, ['navigation:'], 'a reload cancels the chooser with ""');
		reply(wc, 'e');
		assert.deepEqual(received, ['navigation:'], 'the cancelled chooser takes no later reply');
	}

	// (iii) select-bluetooth-device while the main frame is off the app origin is
	// prevented and answered with '', and no candidates reach the page.
	{
		const { webContents: wc } = makeWindow();
		wc.mainFrame = { id: 'off-origin', url: 'https://evil.example/' };
		wc.emit(
			'select-bluetooth-device',
			makeEvent('off-origin'),
			[{ deviceId: 'f', deviceName: 'Printer F' }],
			makeCallback('off-origin')
		);
		const received = calls[calls.length - 1];
		assert.deepEqual(prevented, ['off-origin'], 'the chooser event is prevented');
		assert.deepEqual(received, ['off-origin:'], 'and cancelled with ""');
		assert.equal(wc.sent.length, 0, 'no device list is sent off the app origin');
	}

	console.log('bluetooth-select tests passed');
} finally {
	mutableModule._load = originalLoad;
}
