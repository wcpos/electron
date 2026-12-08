import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';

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
	const { createChooser, isTrustedMainFrame } =
		require('./device-chooser') as typeof import('./device-chooser');

	class FakeWebContents extends EventEmitter {
		mainFrame = { id: 'main-frame', url: 'wcpos://-/index.html' };
		sent: { channel: string; payload: unknown }[] = [];
		send(channel: string, payload: unknown) {
			this.sent.push({ channel, payload });
		}
	}
	const webContents = new FakeWebContents();
	const lastSent = () => webContents.sent[webContents.sent.length - 1];
	const win = new EventEmitter() as EventEmitter & { webContents: FakeWebContents };
	win.webContents = webContents;

	interface Item {
		key: string;
	}
	// The callback records exactly what it was called with: serial cancels with '',
	// HID with no argument, so a cancel must go through `answer`.
	const answered: { label: string; id: string }[] = [];
	const makeChooser = (label: 'serial' | 'hid') =>
		createChooser<Item>({
			window: win as never,
			listChannel: label === 'serial' ? 'serial-ports' : 'hid-devices',
			replyChannel: label === 'serial' ? 'serial-port-selected' : 'hid-device-selected',
			toListItem: (item) => ({ id: item.key, name: `Device ${item.key}` }),
			answer: (callback, id) => {
				answered.push({ label, id });
				callback(id);
			},
			label,
		});
	const serial = makeChooser('serial');
	const hid = makeChooser('hid');
	const reply = (channel: string, id: string, senderFrame: unknown = webContents.mainFrame) =>
		fakeIpcMain.emit(channel, { sender: webContents, senderFrame }, id);

	// --- isTrustedMainFrame: this window's current main frame, on the app origin.
	assert.equal(isTrustedMainFrame(win as never, webContents.mainFrame), true);
	assert.equal(isTrustedMainFrame(win as never, { url: 'wcpos://-/index.html' }), false);
	{
		const appFrame = webContents.mainFrame;
		webContents.mainFrame = { id: 'off-origin', url: 'https://evil.example/' };
		assert.equal(isTrustedMainFrame(win as never, webContents.mainFrame), false);
		webContents.mainFrame = appFrame;
	}

	// --- One pending callback, invoked exactly once, only by a trusted reply. ---
	{
		const calls: (string | undefined)[] = [];
		assert.equal(serial.isOpen(), false);
		serial.update([{ key: 'ignored' }]);
		assert.equal(webContents.sent.length, 0, 'update with no open chooser sends nothing');

		serial.open((id) => calls.push(id), [{ key: 's1' }]);
		assert.equal(serial.isOpen(), true);
		assert.deepEqual(lastSent(), {
			channel: 'serial-ports',
			payload: [{ id: 's1', name: 'Device s1' }],
		});
		serial.update([{ key: 's1' }, { key: 's2' }]);
		assert.deepEqual(lastSent()?.payload, [
			{ id: 's1', name: 'Device s1' },
			{ id: 's2', name: 'Device s2' },
		]);

		// A reply from an untrusted/sub frame, or from another window, cannot complete it.
		reply('serial-port-selected', 's1', { url: 'https://evil.example' });
		fakeIpcMain.emit(
			'serial-port-selected',
			{ sender: new FakeWebContents(), senderFrame: webContents.mainFrame },
			's1'
		);
		assert.deepEqual(calls, []);

		reply('serial-port-selected', 's2');
		assert.deepEqual(calls, ['s2']);
		assert.equal(serial.isOpen(), false);
		reply('serial-port-selected', 's1');
		assert.deepEqual(calls, ['s2'], 'a second reply does nothing');
		const sentCount = webContents.sent.length;
		serial.update([{ key: 's9' }]);
		assert.equal(webContents.sent.length, sentCount, 'no refresh once the chooser resolved');
	}

	// A re-fired chooser replaces the pending callback: only the latest is answered.
	{
		const calls: string[] = [];
		serial.open(() => calls.push('first'), [{ key: 'a' }]);
		serial.open(() => calls.push('second'), [{ key: 'a' }, { key: 'b' }]);
		reply('serial-port-selected', 'b');
		assert.deepEqual(calls, ['second']);
	}

	// Each chooser answers its own reply channel only.
	{
		const calls: string[] = [];
		hid.open((id) => calls.push(`hid:${id}`), [{ key: 'h1' }]);
		reply('serial-port-selected', 'h1');
		assert.deepEqual(calls, []);
		reply('hid-device-selected', 'h1');
		assert.deepEqual(calls, ['hid:h1']);
	}

	// --- Stale reply: a DIFFERENT (but still trusted) frame cannot complete a chooser
	// the previous document opened — the reload case greptile flagged on #318.
	{
		const staleCalls: (string | undefined)[] = [];
		serial.open((id) => staleCalls.push(id), [{ key: 'p1' }]);
		const opener = webContents.mainFrame;
		// The renderer reloads: Electron replaces the main frame with a new object.
		webContents.mainFrame = { id: 'replacement-frame', url: 'wcpos://-/index.html' };
		reply('serial-port-selected', 'p1');
		assert.deepEqual(staleCalls, [], 'a replacement document must not complete the old chooser');
		// Nor can the frame that opened it: that document is gone, so it is not trusted.
		reply('serial-port-selected', 'p1', opener);
		assert.deepEqual(staleCalls, [], 'the replaced document cannot complete it either');
		// The main-frame navigation cancels the chooser with '' instead of stranding it.
		webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
		assert.deepEqual(staleCalls, [''], 'navigation cancels the open chooser');
		reply('serial-port-selected', 'p1');
		assert.deepEqual(staleCalls, [''], 'a reply after the cancel does nothing');
		webContents.mainFrame = opener;
	}

	// --- Navigation: a new main-frame document cancels any open chooser. --------
	{
		const navSerial: (string | undefined)[] = [];
		const navHid: (string | undefined)[] = [];
		const openBoth = () => {
			serial.open((id) => navSerial.push(id), [{ key: 'n1' }]);
			hid.open((id) => navHid.push(id), [{ key: 'nh1' }]);
		};
		const replyBoth = () => {
			reply('serial-port-selected', 'n1');
			reply('hid-device-selected', 'nh1');
		};

		// With nothing open, a navigation answers nothing.
		answered.length = 0;
		webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
		assert.deepEqual(answered, []);

		// An in-page route change and a subframe navigation leave both choosers open.
		openBoth();
		webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
		webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
		assert.deepEqual(navSerial, [], 'same-document/subframe navigation keeps serial open');
		assert.deepEqual(navHid, [], 'same-document/subframe navigation keeps HID open');
		replyBoth();
		assert.deepEqual(navSerial, ['n1'], 'serial chooser still completes after them');
		assert.deepEqual(navHid, ['nh1'], 'HID chooser still completes after them');

		// A main-frame navigation to a new document cancels both, through `answer`
		// with '' (serial first: the order the choosers were created).
		openBoth();
		answered.length = 0;
		webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
		assert.deepEqual(answered, [
			{ label: 'serial', id: '' },
			{ label: 'hid', id: '' },
		]);
		assert.deepEqual(navSerial, ['n1', ''], 'navigation cancels serial');
		assert.deepEqual(navHid, ['nh1', ''], 'navigation cancels HID');
		replyBoth();
		assert.deepEqual(navSerial, ['n1', ''], 'a later serial reply does nothing');
		assert.deepEqual(navHid, ['nh1', ''], 'a later HID reply does nothing');
	}

	// --- Window close removes the reply listeners and drops the pending callback.
	{
		const calls: (string | undefined)[] = [];
		serial.open((id) => calls.push(id), [{ key: 'c1' }]);
		assert.equal(fakeIpcMain.listenerCount('serial-port-selected'), 1);
		assert.equal(fakeIpcMain.listenerCount('hid-device-selected'), 1);
		win.emit('closed');
		assert.equal(fakeIpcMain.listenerCount('serial-port-selected'), 0);
		assert.equal(fakeIpcMain.listenerCount('hid-device-selected'), 0);
		assert.equal(serial.isOpen(), false);
		assert.deepEqual(calls, []);
	}

	console.log('device-chooser tests passed');
} finally {
	mutableModule._load = originalLoad;
}
