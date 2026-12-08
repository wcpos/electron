import {
	type BrowserWindow,
	type Event,
	webContents,
	type WebContents,
	type WebFrameMain,
} from 'electron';

import { isAppUrl } from './app-origin';
import { createChooser, isTrustedMainFrame } from './device-chooser';
import { logger } from './log';

/**
 * Wire Web Serial / WebHID device selection for a window so barcode scanners can
 * connect directly in the Electron shell (wcpos/monorepo#742). Call once per
 * BrowserWindow after creation, alongside `registerBluetoothSelection`.
 *
 * Chromium won't expose serial/HID devices to the renderer unless the main
 * process (a) grants access via `setDevicePermissionHandler` and (b) answers the
 * `select-serial-port` / `select-hid-device` chooser events — otherwise
 * `navigator.serial.requestPort()` / `navigator.hid.requestDevice()` reject and
 * the renderer sees no devices. Each chooser surfaces its candidates to the
 * renderer picker; the pending-callback state machine (one callback, invoked
 * exactly once, answered only by the opener frame) lives in `device-chooser.ts`.
 *
 * These are Session events (not webContents, as Bluetooth is), and a Session is
 * shared across windows, so both choosers are filtered to THIS window — serial by
 * the `webContents` argument, HID by `details.frame`. While a chooser is open the
 * `*-added` / `*-removed` events refresh the candidate list live (they only fire
 * between the select event and its callback — Electron device docs).
 */

interface SerialPortLike {
	portId: string;
	portName?: string;
	displayName?: string;
}

interface HidDeviceLike {
	deviceId: string;
	name?: string;
	productName?: string;
}

interface HidSelectDetails {
	deviceList: HidDeviceLike[];
	frame?: WebFrameMain | null;
}

interface HidDeviceDetails {
	device: HidDeviceLike;
	frame?: unknown;
}

export function registerScannerDeviceSelection(window: BrowserWindow): void {
	const { session } = window.webContents;
	const isThisWindow = (webContents: WebContents | undefined) => webContents === window.webContents;
	const isTrustedFrame = (frame: unknown) => isTrustedMainFrame(window, frame);

	session.setDevicePermissionHandler(
		(details) =>
			(details.deviceType === 'serial' || details.deviceType === 'hid') && isAppUrl(details.origin)
	);
	// 'media' must stay true for the app: once a check handler is registered it
	// answers EVERY navigator.permissions.query(), and permissions.ts grants the app
	// document getUserMedia — denying the check here made the POS camera scanner
	// re-show its "Allow camera" gate on every open (the app could never observe
	// the granted state), while the camera itself worked fine.
	session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
		// 'media' is granted to the app origin only; store pages in an iframe get
		// false. It does not require isMainFrame or webContents, so the scanner gate
		// keeps working if either is not populated for a check.
		if (permission === 'media') return isAppUrl(requestingOrigin);
		return (
			isThisWindow(webContents || undefined) &&
			(permission === 'serial' || permission === 'hid') &&
			details.isMainFrame &&
			isAppUrl(requestingOrigin)
		);
	});

	// --- Serial ---------------------------------------------------------------
	const serial = createChooser<SerialPortLike>({
		window,
		listChannel: 'serial-ports',
		replyChannel: 'serial-port-selected',
		toListItem: (port) => ({
			id: port.portId,
			name: port.portName || port.displayName || port.portId,
		}),
		answer: (callback, portId) => callback(portId), // serial: '' cancels the request
		label: 'serial',
	});
	let serialPorts: SerialPortLike[] = [];

	const onSelectSerialPort = (
		event: Event,
		portList: SerialPortLike[],
		webContents: WebContents,
		callback: (portId: string) => void
	) => {
		// A chooser belonging to ANOTHER window is not ours to answer: return without
		// preventing, so that window's own handler still gets it.
		if (!isThisWindow(webContents)) return;
		// Our window, but an untrusted frame. Returning here would leave the event
		// unprevented, and Electron does not document what it does with an unhandled
		// chooser — so a fail-open is possible and would grant exactly the request
		// this check exists to refuse. Prevent and cancel explicitly instead; '' is
		// the documented cancel signal for serial.
		if (!isTrustedFrame(window.webContents.mainFrame)) {
			event.preventDefault();
			logger.info('[device-select] select-serial-port refused: untrusted frame');
			callback('');
			return;
		}
		event.preventDefault();
		logger.debug(`[device-select] select-serial-port fired with ${portList.length} port(s)`);
		serialPorts = [...portList];
		serial.open(callback, serialPorts);
	};
	const onSerialAdded = (_event: Event, port: SerialPortLike) => {
		if (!serial.isOpen() || serialPorts.some((p) => p.portId === port.portId)) return;
		serialPorts.push(port);
		serial.update(serialPorts);
	};
	const onSerialRemoved = (_event: Event, port: SerialPortLike) => {
		if (!serial.isOpen()) return;
		serialPorts = serialPorts.filter((p) => p.portId !== port.portId);
		serial.update(serialPorts);
	};
	session.on('select-serial-port', onSelectSerialPort);
	session.on('serial-port-added', onSerialAdded);
	session.on('serial-port-removed', onSerialRemoved);

	// --- HID ------------------------------------------------------------------
	const hid = createChooser<HidDeviceLike>({
		window,
		listChannel: 'hid-devices',
		replyChannel: 'hid-device-selected',
		toListItem: (device) => ({
			id: device.deviceId,
			name: device.name || device.productName || device.deviceId,
		}),
		// HID: call with no argument to cancel (an empty string is not a valid id).
		answer: (callback, deviceId) => (deviceId ? callback(deviceId) : callback()),
		label: 'hid',
	});
	let hidDevices: HidDeviceLike[] = [];

	const onSelectHidDevice = (
		event: Event,
		details: HidSelectDetails,
		callback: (deviceId?: string) => void
	) => {
		// Same rule as serial: another window's chooser is left unprevented for that
		// window's handler; an untrusted frame of ours (a subframe, or a frame already
		// gone so it has no owner) is prevented and cancelled, never left to fail open.
		const owner = details.frame ? webContents.fromFrame(details.frame) : undefined;
		if (owner && !isThisWindow(owner)) return;
		if (!isTrustedFrame(details.frame)) {
			event.preventDefault();
			logger.info('[device-select] select-hid-device refused: untrusted frame');
			callback();
			return;
		}
		event.preventDefault();
		logger.debug(
			`[device-select] select-hid-device fired with ${details.deviceList.length} device(s)`
		);
		hidDevices = [...details.deviceList];
		hid.open(callback, hidDevices);
	};
	const onHidAdded = (_event: Event, details: HidDeviceDetails) => {
		if (!hid.isOpen() || !details.device) return;
		if (hidDevices.some((d) => d.deviceId === details.device.deviceId)) return;
		hidDevices.push(details.device);
		hid.update(hidDevices);
	};
	const onHidRemoved = (_event: Event, details: HidDeviceDetails) => {
		if (!hid.isOpen() || !details.device) return;
		hidDevices = hidDevices.filter((d) => d.deviceId !== details.device.deviceId);
		hid.update(hidDevices);
	};
	session.on('select-hid-device', onSelectHidDevice);
	session.on('hid-device-added', onHidAdded);
	session.on('hid-device-removed', onHidRemoved);

	window.on('closed', () => {
		session.removeListener('select-serial-port', onSelectSerialPort);
		session.removeListener('serial-port-added', onSerialAdded);
		session.removeListener('serial-port-removed', onSerialRemoved);
		session.removeListener('select-hid-device', onSelectHidDevice);
		session.removeListener('hid-device-added', onHidAdded);
		session.removeListener('hid-device-removed', onHidRemoved);
	});
}
