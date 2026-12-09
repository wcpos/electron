import assert from 'assert/strict';
import Module from 'module';

type EventListener = (...args: unknown[]) => void;
const createdWindows: BrowserWindowMock[] = [];
let nextLoadResult: Promise<void>;
let throwNextLoad = false;

class BrowserWindowMock {
	webContentsListeners = new Map<string, EventListener>();
	windowListeners = new Map<string, EventListener>();
	closeCalls = 0;
	focusCalls = 0;
	restoreCalls = 0;
	loadCalls = 0;
	visible = false;
	minimized = false;
	webContents = {
		on: (event: string, listener: EventListener) => {
			this.webContentsListeners.set(event, listener);
		},
	};

	constructor() {
		createdWindows.push(this);
	}

	on(event: string, listener: EventListener) {
		this.windowListeners.set(event, listener);
	}
	once(event: string, listener: EventListener) {
		this.windowListeners.set(event, listener);
	}
	emit(event: string, ...args: unknown[]) {
		this.windowListeners.get(event)?.(...args);
	}
	emitWebContents(event: string, ...args: unknown[]) {
		this.webContentsListeners.get(event)?.(...args);
	}
	loadURL(): Promise<void> {
		this.loadCalls++;
		if (throwNextLoad) {
			throwNextLoad = false;
			throw new Error('loadURL threw');
		}
		return nextLoadResult;
	}
	isDestroyed() {
		return false;
	}
	isVisible() {
		return this.visible;
	}
	isMinimized() {
		return this.minimized;
	}
	restore() {
		this.restoreCalls++;
		this.minimized = false;
	}
	show() {}
	focus() {
		this.focusCalls++;
	}
	close() {
		this.closeCalls++;
	}
}

type IpcListener = (event: unknown, args: unknown) => Promise<unknown>;
const electronMock = { BrowserWindow: BrowserWindowMock };
const loggerMock = { info() {}, warn() {}, error() {} };

type ModuleWithMutableLoad = typeof Module & {
	_load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
};

const mutableModule = Module as ModuleWithMutableLoad;
const originalLoad = mutableModule._load;
mutableModule._load = function patchedLoad(
	request: string,
	parent: NodeModule | null,
	isMain: boolean
) {
	if (request === 'electron') return electronMock;
	if (request === './log') return { logger: loggerMock, logger2: loggerMock };
	if (request === './window') return { getMainWindow: (): null => null };
	return originalLoad.call(this, request, parent, isMain);
};

async function isPending(p: Promise<unknown>): Promise<boolean> {
	const sentinel = Symbol('pending');
	return (
		(await Promise.race([p, new Promise((resolve) => setImmediate(() => resolve(sentinel)))])) ===
		sentinel
	);
}

async function main() {
	process.exitCode = 1;
	let listener: IpcListener;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		({ authPrompt: listener } = require('./auth-handler') as { authPrompt: IpcListener });
	} finally {
		mutableModule._load = originalLoad;
	}
	assert.ok(listener, 'auth-handler should export the auth:prompt handler');

	// Aborted initial load keeps the login open.
	{
		nextLoadResult = Promise.reject(
			Object.assign(
				new Error("ERR_ABORTED (-3) loading 'https://store.example.com/wp-login.php'"),
				{ code: 'ERR_ABORTED', errno: -3 }
			)
		);
		const promise = listener(
			{},
			{ authUrl: 'https://store.example.com/wp-login.php', redirectUri: 'wcpos://auth' }
		);
		const window = createdWindows[0];
		assert.equal(await isPending(promise), true);
		assert.equal(window.closeCalls, 0);
		window.emitWebContents(
			'will-navigate',
			{ preventDefault() {} },
			'wcpos://auth?access_token=abc'
		);
		assert.equal(await isPending(promise), false);
		assert.deepEqual(await promise, { type: 'success', params: { access_token: 'abc' } });
	}

	// Errno -3 alone is also ignored.
	{
		nextLoadResult = Promise.reject(Object.assign(new Error('aborted'), { errno: -3 }));
		const promise = listener(
			{},
			{ authUrl: 'https://store.example.com/wp-login.php', redirectUri: 'wcpos://auth' }
		);
		const window = createdWindows[1];
		assert.equal(await isPending(promise), true);
		assert.equal(window.closeCalls, 0);
		window.emit('closed');
		assert.equal(await isPending(promise), false);
		assert.deepEqual(await promise, { type: 'dismiss' });
	}

	// Other load errors still fail the login.
	{
		nextLoadResult = Promise.reject(
			Object.assign(
				new Error("ERR_NAME_NOT_RESOLVED (-105) loading 'https://store.example.com/wp-login.php'"),
				{ code: 'ERR_NAME_NOT_RESOLVED', errno: -105 }
			)
		);
		const promise = listener(
			{},
			{ authUrl: 'https://store.example.com/wp-login.php', redirectUri: 'wcpos://auth' }
		);
		const window = createdWindows[2];
		assert.equal(await isPending(promise), false);
		assert.deepEqual(await promise, {
			type: 'error',
			error:
				"Failed to load auth page: ERR_NAME_NOT_RESOLVED (-105) loading 'https://store.example.com/wp-login.php'",
		});
		assert.equal(window.closeCalls, 1);
	}

	// One login window per site. Every case below settles its windows, so the registry is
	// empty again; each case's first call creating a new window proves the last one cleaned up.
	const SITE = 'https://store.example.com/wcpos-login/';
	const prompt = (state?: string, site = SITE) =>
		listener(
			{},
			{
				authUrl: state === undefined ? site : `${site}?state=${state}`,
				redirectUri: 'wcpos://auth',
				state,
			}
		);
	const redirect = (window: BrowserWindowMock, url: string) =>
		window.emitWebContents('will-navigate', { preventDefault() {} }, url);
	nextLoadResult = new Promise<void>(() => {});

	// Six concurrent callers share one window and each gets its own state back.
	{
		const before = createdWindows.length;
		const states = ['s0', 's1', 's2', 's3', 's4', 's5'];
		const promises = [prompt(states[0])];
		assert.equal(createdWindows.length, before + 1);
		const window = createdWindows[before];
		window.visible = true;
		window.minimized = true;
		const focusBefore = window.focusCalls;
		promises.push(...states.slice(1).map((state) => prompt(state)));
		assert.equal(createdWindows.length, before + 1, 'joiners must not open another window');
		assert.equal(window.loadCalls, 1, 'joiners must not reload the open window');
		assert.equal(window.restoreCalls, 1, 'a minimized login window is restored');
		assert.ok(window.focusCalls > focusBefore, 'a joiner brings the open window forward');
		for (const promise of promises) assert.equal(await isPending(promise), true);
		redirect(window, 'wcpos://auth?access_token=abc&state=s0');
		const results = await Promise.all(promises);
		results.forEach((result, index) => {
			assert.deepEqual(result, {
				type: 'success',
				params: { access_token: 'abc', state: states[index] },
			});
		});
		assert.equal(window.closeCalls, 1);
	}

	// A redirect whose state is not the owner's gives joiners no tokens.
	for (const [redirectUrl, ownerParams] of [
		['wcpos://auth?access_token=abc&state=evil', { access_token: 'abc', state: 'evil' }],
		['wcpos://auth?access_token=abc', { access_token: 'abc' }],
	] as const) {
		const before = createdWindows.length;
		const promises = ['s0', 's1', 's2'].map((state) => prompt(state));
		assert.equal(createdWindows.length, before + 1);
		redirect(createdWindows[before], redirectUrl);
		const [owner, ...joiners] = await Promise.all(promises);
		assert.deepEqual(owner, { type: 'success', params: ownerParams });
		for (const joiner of joiners) {
			assert.deepEqual(joiner, { type: 'error', error: 'Login returned an unexpected state' });
			assert.ok(!JSON.stringify(joiner).includes('access_token'));
		}
	}

	// Closing the window dismisses every caller, and the next call opens exactly one window.
	{
		const before = createdWindows.length;
		const first = prompt('s0');
		const window = createdWindows[before];
		const focusBefore = window.focusCalls;
		const promises = [first, prompt('s1'), prompt('s2')];
		assert.equal(window.focusCalls, focusBefore, 'a window not yet visible is left to reveal');
		window.emit('closed');
		for (const result of await Promise.all(promises)) {
			assert.deepEqual(result, { type: 'dismiss' });
		}
		assert.equal(createdWindows.length, before + 1, 'closing must not open another window');
		const next = prompt('s3');
		assert.equal(createdWindows.length, before + 2);
		createdWindows[before + 1].emit('closed');
		assert.deepEqual(await next, { type: 'dismiss' });
	}

	// Two sites at once: separate windows, separate callers, no cross-delivery.
	{
		const SITE_A = 'https://a.example.com/wcpos-login/';
		const SITE_B = 'https://b.example.com/wcpos-login/';
		const before = createdWindows.length;
		const a = [prompt('a0', SITE_A), prompt('a1', SITE_A)];
		const b = [prompt('b0', SITE_B), prompt('b1', SITE_B)];
		assert.equal(createdWindows.length, before + 2);
		const [windowA, windowB] = [createdWindows[before], createdWindows[before + 1]];
		redirect(windowA, 'wcpos://auth?access_token=tokA&state=a0');
		assert.deepEqual(await Promise.all(a), [
			{ type: 'success', params: { access_token: 'tokA', state: 'a0' } },
			{ type: 'success', params: { access_token: 'tokA', state: 'a1' } },
		]);
		for (const promise of b) assert.equal(await isPending(promise), true);
		assert.equal(windowB.closeCalls, 0);
		redirect(windowB, 'wcpos://auth?access_token=tokB&state=b0');
		assert.deepEqual(await Promise.all(b), [
			{ type: 'success', params: { access_token: 'tokB', state: 'b0' } },
			{ type: 'success', params: { access_token: 'tokB', state: 'b1' } },
		]);
	}

	// Escape cancels every caller.
	{
		const before = createdWindows.length;
		const promises = [prompt('s0'), prompt('s1')];
		assert.equal(createdWindows.length, before + 1);
		createdWindows[before].emitWebContents(
			'before-input-event',
			{},
			{ type: 'keyDown', key: 'Escape' }
		);
		assert.deepEqual(await Promise.all(promises), [{ type: 'cancel' }, { type: 'cancel' }]);
	}

	// A load failure fails every caller with the same error.
	{
		const before = createdWindows.length;
		const promises = [prompt('s0'), prompt('s1')];
		assert.equal(createdWindows.length, before + 1);
		createdWindows[before].emitWebContents('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED');
		const error = { type: 'error', error: 'Failed to load auth page: ERR_NAME_NOT_RESOLVED' };
		assert.deepEqual(await Promise.all(promises), [error, error]);
	}

	// An owner without a state (older renderer) shares the result unchanged; a joiner without
	// a state behind an owner with one gets the matched result unchanged.
	{
		const before = createdWindows.length;
		const stateless = [prompt(), prompt('s1')];
		assert.equal(createdWindows.length, before + 1);
		redirect(createdWindows[before], 'wcpos://auth?access_token=abc');
		const success = { type: 'success', params: { access_token: 'abc' } };
		assert.deepEqual(await Promise.all(stateless), [success, success]);

		const promises = [prompt('s0'), prompt()];
		assert.equal(createdWindows.length, before + 2);
		redirect(createdWindows[before + 1], 'wcpos://auth?access_token=abc&state=s0');
		const matched = { type: 'success', params: { access_token: 'abc', state: 's0' } };
		assert.deepEqual(await Promise.all(promises), [matched, matched]);
	}

	const call = (authUrl: string, state?: string, redirectUri = 'wcpos://auth') =>
		listener({}, { authUrl, redirectUri, state });

	// Same host, different paths: separate windows, each caller gets only its own token.
	{
		const before = createdWindows.length;
		const a = call('https://h.example.com/a/wcpos-login/?state=x0', 'x0');
		const b = call('https://h.example.com/b/wcpos-login/?state=x1', 'x1');
		assert.equal(createdWindows.length, before + 2, 'different paths must not share a window');
		redirect(createdWindows[before], 'wcpos://auth?access_token=tokA&state=x0');
		assert.deepEqual(await a, { type: 'success', params: { access_token: 'tokA', state: 'x0' } });
		assert.equal(await isPending(b), true);
		redirect(createdWindows[before + 1], 'wcpos://auth?access_token=tokB&state=x1');
		assert.deepEqual(await b, { type: 'success', params: { access_token: 'tokB', state: 'x1' } });
	}

	// Same path, different extra query (the demo button's user=demo): separate windows, and the
	// demo tokens reach only the demo caller.
	{
		const before = createdWindows.length;
		const normal = call(`${SITE}?state=n0`, 'n0');
		const demo = call(`${SITE}?user=demo&state=d0`, 'd0');
		assert.equal(createdWindows.length, before + 2, 'a demo login must not join a normal one');
		redirect(createdWindows[before + 1], 'wcpos://auth?access_token=demoTok&state=d0');
		assert.deepEqual(await demo, {
			type: 'success',
			params: { access_token: 'demoTok', state: 'd0' },
		});
		assert.equal(await isPending(normal), true, 'the normal caller must not get the demo tokens');
		createdWindows[before].emit('closed');
		assert.deepEqual(await normal, { type: 'dismiss' });
	}

	// The same login apart from state and hash joins one window.
	{
		const before = createdWindows.length;
		const promises = [call(`${SITE}?state=h0#one`, 'h0'), call(`${SITE}?state=h1#two`, 'h1')];
		assert.equal(createdWindows.length, before + 1, 'state and hash must not split a login');
		redirect(createdWindows[before], 'wcpos://auth?access_token=abc&state=h0');
		assert.deepEqual(await Promise.all(promises), [
			{ type: 'success', params: { access_token: 'abc', state: 'h0' } },
			{ type: 'success', params: { access_token: 'abc', state: 'h1' } },
		]);
	}

	// A different redirectUri is a different login, even for the same authUrl apart from state.
	{
		const before = createdWindows.length;
		const first = call(`${SITE}?state=r0`, 'r0', 'wcpos://auth');
		const second = call(`${SITE}?state=r1`, 'r1', 'https://app.example.com/callback');
		assert.equal(createdWindows.length, before + 2, 'a different redirectUri must not join');
		createdWindows[before].emit('closed');
		createdWindows[before + 1].emit('closed');
		assert.deepEqual(await Promise.all([first, second]), [
			{ type: 'dismiss' },
			{ type: 'dismiss' },
		]);
	}

	// An opaque-origin or unparseable URL keeps its state in the key, so it never joins.
	assert.equal(new URL('custom-scheme:login').origin, 'null');
	assert.throws(() => new URL('not a url ?state=u0'));
	for (const [urlA, urlB] of [
		['custom-scheme:login?state=o0', 'custom-scheme:login?state=o1'],
		['not a url ?state=u0', 'not a url ?state=u1'],
	]) {
		const before = createdWindows.length;
		const promises = [call(urlA, 's0'), call(urlB, 's1')];
		assert.equal(createdWindows.length, before + 2, `${urlA} must not join ${urlB}`);
		createdWindows[before].emit('closed');
		createdWindows[before + 1].emit('closed');
		assert.deepEqual(await Promise.all(promises), [{ type: 'dismiss' }, { type: 'dismiss' }]);
	}

	// Setup that throws leaves nothing registered: the next call opens a new window.
	{
		const before = createdWindows.length;
		throwNextLoad = true;
		await assert.rejects(call(`${SITE}?state=t0`, 't0'), /loadURL threw/);
		assert.equal(createdWindows.length, before + 1);
		const next = call(`${SITE}?state=t1`, 't1');
		assert.equal(createdWindows.length, before + 2, 'must not join a window whose setup threw');
		redirect(createdWindows[before + 1], 'wcpos://auth?access_token=abc&state=t1');
		assert.deepEqual(await next, { type: 'success', params: { access_token: 'abc', state: 't1' } });
	}

	// Prompts arriving in separate ticks (as real IPC does) still join the one open window.
	{
		const before = createdWindows.length;
		const promises = [prompt('t0')];
		assert.equal(createdWindows.length, before + 1);
		await new Promise((r) => setImmediate(r));
		promises.push(prompt('t1'));
		assert.equal(
			createdWindows.length,
			before + 1,
			'a prompt in a later tick must join the open window'
		);
		await new Promise((r) => setImmediate(r));
		promises.push(prompt('t2'));
		assert.equal(createdWindows.length, before + 1);
		redirect(createdWindows[before], 'wcpos://auth?access_token=abc&state=t0');
		assert.deepEqual(
			await Promise.all(promises),
			['t0', 't1', 't2'].map((state) => ({
				type: 'success',
				params: { access_token: 'abc', state },
			}))
		);
	}

	process.exitCode = 0;
	console.log('auth handler assertions passed');
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
