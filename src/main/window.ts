import * as path from 'path';

import { app, BrowserWindow } from 'electron';
import serve from 'electron-serve';

import { guardMainFrameNavigation } from './app-origin';
import { getInstallId } from './install-id';
import { logger as log } from './log';
import { openExternalSafely } from './safe-external-url';
import { applyWindowColorScheme, isWindowColorScheme, titleBarOptions } from './title-bar';
import { isDevelopment } from './util';
import { revealWhenReady } from './window-reveal';

import type { SendListener } from './ipc-handlers';

// Keep in sync with src/preload.ts.
const APP_VERSION_ARG_PREFIX = '--wcpos-app-version=';
const INSTALL_ID_ARG_PREFIX = '--wcpos-install-id=';

// Set up electron-serve
let loadURL: (window: BrowserWindow) => void;

if (isDevelopment) {
	const expoPort = process.env.EXPO_PORT || '8088';
	loadURL = (window: BrowserWindow) => window.loadURL(`http://localhost:${expoPort}`);
} else {
	// In production mode, serve the 'dist' directory from resources
	const pathToDist = path.join(process.resourcesPath, 'dist');
	loadURL = serve({
		directory: pathToDist,
		scheme: 'wcpos',
	});
}

let mainWindow: BrowserWindow | null = null;

export const createWindow = (): BrowserWindow => {
	// Create the browser window.
	mainWindow = new BrowserWindow({
		show: false,
		width: 1024,
		height: 728,
		icon: path.join(__dirname, '../../icons/icon.ico'),
		// No native title bar; see title-bar.ts for what replaces it.
		...titleBarOptions(),
		webPreferences: {
			preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
			sandbox: false, // Required for preload script to work
			nodeIntegration: false, // Prevent Node.js integration for security reasons
			contextIsolation: true, // Protect against prototype pollution
			// A POS must keep syncing while minimised or covered by another window.
			// Chromium's default throttles a hidden renderer's timers to 1/minute
			// (macOS occlusion counts as hidden), which batches every sync lane into
			// one burst per minute and starves the token refresh. Note the documented
			// side effect: with throttling off, document.visibilityState stays
			// 'visible' even minimised/occluded, so the renderer's Page Visibility
			// cadence decay never engages on desktop — deliberate: a minimised POS
			// syncs at foreground cadence, and the user-activity idle decay (which
			// needs no visibility signal) is what quiets an unattended till.
			backgroundThrottling: false,
			additionalArguments: [
				`${APP_VERSION_ARG_PREFIX}${app.getVersion()}`,
				`${INSTALL_ID_ARG_PREFIX}${getInstallId()}`,
			],
		},
		backgroundColor: '#fff',
	});

	if (isDevelopment) {
		mainWindow.webContents.openDevTools();
	}

	guardMainFrameNavigation(mainWindow.webContents);

	// Load the application
	loadURL(mainWindow);

	revealWhenReady(mainWindow, () => {
		if (!mainWindow) {
			throw new Error('"mainWindow" is not defined');
		}
		if (process.env.START_MINIMIZED) {
			mainWindow.minimize();
		} else {
			mainWindow.show();
		}
	});

	mainWindow.on('closed', () => {
		mainWindow = null;
	});

	// Open external URLs in the user's default browser
	// Auth is now handled via IPC in auth-handler.ts
	mainWindow.webContents.setWindowOpenHandler(({ url }) => {
		void openExternalSafely(url);
		return { action: 'deny' };
	});

	// Handle failed loads
	let retryCount = 0;
	const MAX_RETRIES = 30; // ~60 seconds of retries

	mainWindow.webContents.on('did-fail-load', async (event, errorCode, errorDescription) => {
		log.error(`did fail load with code ${errorCode}: ${errorDescription}`);
		if (errorDescription === 'ERR_CONNECTION_REFUSED') {
			if (retryCount >= MAX_RETRIES) {
				log.error('Max retries reached, giving up on dev server connection');
				return;
			}
			retryCount++;
			// Metro dev server isn't ready yet — retry after a short delay
			log.info('Dev server not ready, retrying in 2s...');
			setTimeout(() => {
				if (mainWindow && !mainWindow.isDestroyed()) {
					loadURL(mainWindow);
				}
			}, 2000);
		} else {
			log.error(`Load failed without retry: ${errorDescription}`);
		}
	});

	return mainWindow;
};

export const getMainWindow = (): BrowserWindow | null => {
	return mainWindow;
};

// The renderer reports its theme so the Windows/Linux window controls stay legible on it.
export const onWindowColorScheme: SendListener<'window-color-scheme'> = (
	event,
	scheme: unknown
) => {
	if (!isWindowColorScheme(scheme)) {
		log.warn(`[window-color-scheme] ignored unknown scheme: ${String(scheme)}`);
		return;
	}
	const window = BrowserWindow.fromWebContents(event.sender);
	if (window) applyWindowColorScheme(window, scheme);
};
