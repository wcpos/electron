import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { crossCheckArtifact, findPageTarget } from './smoke-packaged-app.mjs';

const script = fileURLToPath(new URL('./smoke-packaged-app.mjs', import.meta.url));
const wait = (ms) =>
	new Promise((resolve) => {
		setTimeout(resolve, ms).unref();
	});

test('bounds a stalled CDP target request by the discovery deadline', async (t) => {
	const server = http.createServer(() => {});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(9412, '127.0.0.1', resolve);
	});
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});

	const page = await Promise.race([
		findPageTarget(Date.now() + 100),
		wait(2_000).then(() => {
			throw new Error('findPageTarget outlived its deadline');
		}),
	]);
	assert.equal(page, null);
});

test('closes the loopback server when temporary-profile setup fails', async () => {
	const missingTemp = path.join(path.dirname(script), `.missing-smoke-temp-${process.pid}`);
	const child = spawn(process.execPath, [script, script], {
		env: { ...process.env, TMPDIR: missingTemp, TMP: missingTemp, TEMP: missingTemp },
		stdio: ['ignore', 'ignore', 'pipe'],
	});
	let stderr = '';
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (chunk) => {
		stderr += chunk;
	});

	const result = await Promise.race([
		new Promise((resolve, reject) => {
			child.once('error', reject);
			child.once('exit', (code, signal) => resolve({ code, signal }));
		}),
		wait(2_000).then(() => {
			child.kill('SIGKILL');
			throw new Error('smoke process remained alive after setup failed');
		}),
	]);

	assert.deepEqual(result, { code: 1, signal: null });
	assert.match(stderr, /ENOENT/);
});

/** A fake .app with the two halves the static cross-check reads; `omit` drops one of them. */
function fakeApp(t, { preload = "const INVOKE_CHANNELS = ['http-request', 'novu'];", renderer = true } = {}) {
	const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcpos-smoke-fixture-'));
	t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
	const resources = path.join(appDir, 'Contents', 'Resources');
	if (preload !== null) {
		const preloadDir = path.join(resources, 'app', '.webpack', 'renderer', 'main_window');
		fs.mkdirSync(preloadDir, { recursive: true });
		fs.writeFileSync(path.join(preloadDir, 'preload.cjs'), preload);
	}
	if (renderer) {
		const jsDir = path.join(resources, 'dist', '_expo', 'static', 'js', 'web');
		fs.mkdirSync(jsDir, { recursive: true });
		fs.writeFileSync(path.join(jsDir, 'entry.js'), "window.ipcRenderer.invoke('http-request', {});");
	}
	return appDir;
}

test('the static cross-check passes a self-consistent artifact', (t) => {
	assert.doesNotThrow(() => crossCheckArtifact(fakeApp(t)));
});

test('the static cross-check fails when the packaged preload is missing', (t) => {
	assert.throws(() => crossCheckArtifact(fakeApp(t, { preload: null })), /preload not found/);
});

test('the static cross-check fails when the preload has no readable INVOKE_CHANNELS', (t) => {
	assert.throws(
		() => crossCheckArtifact(fakeApp(t, { preload: 'const allowed = channels();' })),
		/could not read INVOKE_CHANNELS/
	);
});

test('the static cross-check fails when the renderer bundle is missing', (t) => {
	assert.throws(() => crossCheckArtifact(fakeApp(t, { renderer: false })), /renderer bundle not found/);
});
