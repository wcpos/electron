import { BrowserWindow } from 'electron';

import { logger as log } from './log';
import { urlForLog } from './url-for-log';
import { getMainWindow } from './window';
import { revealWhenReady } from './window-reveal';

import type { AuthPromptParams, AuthResult } from '../ipc-channels';
import type { InvokeHandler } from './ipc-handlers';

export type { AuthPromptParams, AuthResult } from '../ipc-channels';

/**
 * Parse auth tokens from a redirect URL
 */
function parseAuthUrl(url: string): AuthResult {
	try {
		const urlObj = new URL(url);

		// Try query params first, then hash fragment
		let params: URLSearchParams;
		if (urlObj.search) {
			params = urlObj.searchParams;
		} else if (urlObj.hash) {
			params = new URLSearchParams(urlObj.hash.slice(1));
		} else {
			return {
				type: 'error',
				error: 'No auth parameters found in URL',
			};
		}

		// Check for error response
		const error = params.get('error');
		if (error) {
			return {
				type: 'error',
				error: params.get('error_description') || error,
			};
		}

		// Convert URLSearchParams to plain object
		const authParams: Record<string, string> = {};
		params.forEach((value, key) => {
			authParams[key] = value;
		});

		return {
			type: 'success',
			params: authParams,
		};
	} catch (err) {
		return {
			type: 'error',
			error: err instanceof Error ? err.message : 'Failed to parse auth URL',
		};
	}
}

/** One `auth:prompt` call waiting on a login window, with the CSRF state it was given. */
interface LoginWaiter {
	state: string | undefined;
	resolve: (result: AuthResult) => void;
}

/** An open login window; `waiters[0]` is the owner, the call that created the window. */
interface LoginSession {
	window: BrowserWindow;
	ownerState: string | undefined;
	waiters: LoginWaiter[];
}

/**
 * Open login windows by site key. A rejected refresh token in the renderer can fire one
 * `auth:prompt` per in-flight request, so later calls for the same site join the open
 * window instead of stacking another one.
 */
const openLogins = new Map<string, LoginSession>();

/**
 * The login a prompt asks for: the auth URL without its `state` query parameter or hash, plus
 * the redirect URI. Only `state` differs between calls for the same login (it is random per
 * call); every other query param (e.g. the demo button's `user=demo`) and the redirect URI pick
 * a different login, which must not share a window or its tokens. A URL that does not parse,
 * or whose origin is opaque ('null', e.g. a custom scheme), keys on the raw string, state
 * included, so it never joins another window.
 */
function loginKey(authUrl: string, redirectUri: string): string {
	try {
		const url = new URL(authUrl);
		if (url.origin === 'null') return `${authUrl}\n${redirectUri}`;
		url.searchParams.delete('state');
		url.hash = '';
		return `${url.toString()}\n${redirectUri}`;
	} catch {
		return `${authUrl}\n${redirectUri}`;
	}
}

/**
 * What a joiner receives from a window opened with the owner's state. Tokens pass on only when
 * the redirect echoed the owner's state; the joiner then gets its own state back, so its own
 * renderer-side CSRF check passes. With no owner state (older renderer) there is nothing to check.
 */
function resultForJoiner(
	result: AuthResult,
	ownerState: string | undefined,
	joinerState: string | undefined
): AuthResult {
	if (result.type !== 'success' || ownerState === undefined) return result;
	if (result.params?.state !== ownerState) {
		return { type: 'error', error: 'Login returned an unexpected state' };
	}
	if (joinerState === undefined) return result;
	return { type: 'success', params: { ...result.params, state: joinerState } };
}

/** Wait on the open login window for the same site, bringing it forward if it is showing. */
function joinLogin(
	session: LoginSession,
	authUrl: string,
	state: string | undefined
): Promise<AuthResult> {
	log.info(`Auth prompt joined an open login window: ${urlForLog(authUrl)}`);
	const promise = new Promise<AuthResult>((resolve) => {
		session.waiters.push({ state, resolve });
	});
	const authWindow = session.window;
	// Not yet visible: revealWhenReady will show and focus it.
	if (!authWindow.isDestroyed() && authWindow.isVisible()) {
		if (authWindow.isMinimized()) authWindow.restore();
		authWindow.focus();
	}
	return promise;
}

/**
 * The `auth:prompt` handler: opens the login window and resolves with the redirect's result.
 * At most one window per site is open at a time; later calls for that site join it.
 */
export const authPrompt: InvokeHandler<'auth:prompt'> = async (
	_event,
	params: AuthPromptParams
): Promise<AuthResult> => {
	const { authUrl, redirectUri, state } = params;

	log.info(`Auth prompt requested: ${urlForLog(authUrl)}`);
	log.info(`Redirect URI: ${redirectUri}`);

	const key = loginKey(authUrl, redirectUri);
	const openSession = openLogins.get(key);
	if (openSession) return joinLogin(openSession, authUrl, state);

	const mainWindow = getMainWindow();

	return new Promise((resolve) => {
		// Create auth window (non-modal so user can cancel and return to app)
		const authWindow = new BrowserWindow({
			width: 500,
			height: 600,
			parent: mainWindow || undefined,
			modal: false, // Non-modal so user can access main app
			show: false,
			autoHideMenuBar: true,
			title: 'Login - Press Escape or close window to cancel',
			webPreferences: {
				nodeIntegration: false,
				contextIsolation: true,
				// No preload needed - just loading external auth page
				// Isolated session: external login pages must not share the
				// default session, where the wcpos-image:// handler is
				// registered — a hostile page there could use it as an SSRF
				// read-proxy through the main process. Auth tokens come back
				// via redirect interception (will-navigate/will-redirect),
				// not cookies, so isolation does not affect the auth flow.
				// persist: keeps the user's WP login for future prompts.
				partition: 'persist:external-auth',
			},
		});

		const session: LoginSession = {
			window: authWindow,
			ownerState: state,
			waiters: [{ state, resolve }],
		};

		let resolved = false;

		const cleanup = () => {
			if (!authWindow.isDestroyed()) {
				authWindow.close();
			}
		};

		const resolveOnce = (result: AuthResult) => {
			if (resolved) return;
			resolved = true;
			log.info(`Auth result: ${result.type}`);
			// Unregister before resolving anyone, so a call made after this opens a fresh window.
			if (openLogins.get(key) === session) openLogins.delete(key);
			cleanup();
			// The owner gets the result as is (the renderer checks its state); joiners get theirs.
			session.waiters.forEach((waiter, index) => {
				waiter.resolve(
					index === 0 ? result : resultForJoiner(result, session.ownerState, waiter.state)
				);
			});
		};

		// Show window when ready
		revealWhenReady(authWindow, () => {
			authWindow.show();
			// Focus the auth window so user can interact with it
			authWindow.focus();
		});

		// Handle Escape key to cancel auth
		authWindow.webContents.on('before-input-event', (_event, input) => {
			if (input.type === 'keyDown' && input.key === 'Escape') {
				log.info('Auth cancelled via Escape key');
				resolveOnce({ type: 'cancel' });
			}
		});

		// Handle window closed by user
		authWindow.on('closed', () => {
			resolveOnce({ type: 'dismiss' });
		});

		// Listen for navigation to our redirect URI or wcpos:// scheme
		authWindow.webContents.on('will-navigate', (event, navigationUrl) => {
			log.info(`Auth window navigating to: ${urlForLog(navigationUrl)}`);

			// Check if this is our redirect
			if (navigationUrl.startsWith(redirectUri) || navigationUrl.startsWith('wcpos://')) {
				event.preventDefault();
				log.info(`Auth redirect detected: ${urlForLog(navigationUrl)}`);
				const result = parseAuthUrl(navigationUrl);
				resolveOnce(result);
			}
		});

		// Also handle redirects that happen via location change
		authWindow.webContents.on('will-redirect', (event, navigationUrl) => {
			log.info(`Auth window redirecting to: ${urlForLog(navigationUrl)}`);

			if (navigationUrl.startsWith(redirectUri) || navigationUrl.startsWith('wcpos://')) {
				event.preventDefault();
				log.info(`Auth redirect detected: ${urlForLog(navigationUrl)}`);
				const result = parseAuthUrl(navigationUrl);
				resolveOnce(result);
			}
		});

		// Handle navigation failures
		authWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
			// Ignore aborted loads (happens when we prevent navigation)
			if (errorCode === -3) return;

			log.error(`Auth window failed to load: ${errorCode} - ${errorDescription}`);
			resolveOnce({
				type: 'error',
				error: `Failed to load auth page: ${errorDescription}`,
			});
		});

		// Load the auth URL
		authWindow.loadURL(authUrl).catch((err) => {
			// ERR_ABORTED (-3): the initial navigation was replaced by a newer one (a JS
			// or meta redirect on the auth page, or our own preventDefault on the
			// redirect URI). The window carries on with that navigation, so this is not
			// a failure; did-fail-load above ignores -3 for the same reason.
			if (err?.code === 'ERR_ABORTED' || err?.errno === -3) {
				log.info('Auth page initial load aborted by a newer navigation');
				return;
			}
			log.error(`Failed to load auth URL: ${err.message}`);
			resolveOnce({
				type: 'error',
				error: `Failed to load auth page: ${err.message}`,
			});
		});

		// Registered last, so setup that throws leaves no dead window for later calls to join.
		if (!resolved) openLogins.set(key, session);
	});
};
