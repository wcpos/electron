import { type BluetoothDevice, type BrowserWindow } from 'electron';

import { createChooser, isTrustedMainFrame } from './device-chooser';
import { logger } from './log';

/**
 * Wire Bluetooth device selection for a window. Call once per BrowserWindow after creation.
 *
 * Chromium fires `select-bluetooth-device` repeatedly during one requestDevice() chooser
 * session as the candidate list grows. Only the LATEST callback may be invoked, exactly
 * once: each firing re-opens the one chooser with the newest callback and list, so a
 * single persistent reply listener holds a single pending callback instead of queueing
 * one `ipcMain.once` per firing (stale FIFO listeners ate real selections). The state
 * machine (trusted opener frame, navigation cancel, cleanup) lives in `device-chooser.ts`.
 */
export function registerBluetoothSelection(window: BrowserWindow): void {
	const chooser = createChooser<BluetoothDevice>({
		window,
		listChannel: 'bluetooth-devices',
		replyChannel: 'bluetooth-device-selected',
		toListItem: (device) => ({ id: device.deviceId, name: device.deviceName }),
		answer: (callback, deviceId) => callback(deviceId), // '' cancels the chooser
		label: 'bluetooth',
	});

	window.webContents.on('select-bluetooth-device', (event, devices, callback) => {
		event.preventDefault();
		// Off the app origin no page may pick a device: cancel rather than leave the
		// request unanswered.
		if (!isTrustedMainFrame(window, window.webContents.mainFrame)) {
			logger.info('[bluetooth] select-bluetooth-device refused: main frame off the app origin');
			callback('');
			return;
		}
		logger.debug(`[bluetooth] select-bluetooth-device fired with ${devices.length} device(s)`);
		chooser.open(callback, devices);
	});
}
