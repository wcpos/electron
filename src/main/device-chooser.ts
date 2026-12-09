import { type BrowserWindow, ipcMain, type IpcMainEvent } from 'electron';

import { isAppUrl } from './app-origin';
import { logger } from './log';

/**
 * The state machine behind a device chooser (Bluetooth, serial, HID): one pending callback,
 * invoked exactly once, answered only by the renderer document that opened it.
 *
 * - The reply must come from this window's trusted main frame AND the frame that
 *   opened the chooser: after a reload the replacement document is also trusted,
 *   and without the opener check it could complete the previous document's request.
 * - A cross-document main-frame navigation cancels the open chooser rather than
 *   stranding its callback. In-page route changes and subframe navigations (the
 *   checkout iframe) leave it open.
 * - The reply listener goes on the window's 'closed'.
 *
 * The event wiring (which Electron event opens it, owner lookup, hot-plug) stays
 * with each device's adapter.
 */
export interface ChooserSpec<Item> {
	window: BrowserWindow;
	listChannel: 'bluetooth-devices' | 'serial-ports' | 'hid-devices';
	replyChannel: 'bluetooth-device-selected' | 'serial-port-selected' | 'hid-device-selected';
	toListItem(item: Item): { id: string; name: string };
	/** Complete the request; `id` is '' for a cancel (hid: no-arg cancel; bt/serial: ''). */
	answer(callback: (id?: string) => void, id: string): void;
	/** Names the device in log lines. */
	label: string;
}

export interface Chooser<Item> {
	open(callback: (id?: string) => void, items: Item[]): void;
	update(items: Item[]): void;
	isOpen(): boolean;
}

/** The frame is this window's current main frame, showing the app. */
export function isTrustedMainFrame(window: BrowserWindow, frame: unknown): boolean {
	const mainFrame = window.webContents.mainFrame;
	return !!mainFrame && frame === mainFrame && isAppUrl(mainFrame.url);
}

export function createChooser<Item>(spec: ChooserSpec<Item>): Chooser<Item> {
	const { window, label } = spec;
	let pending: ((id?: string) => void) | null = null;
	let pendingFrame: unknown = null;

	const send = (items: Item[]) =>
		window.webContents.send(spec.listChannel, items.map(spec.toListItem));

	const onReply = (event: IpcMainEvent, id: string) => {
		if (event.sender !== window.webContents || !isTrustedMainFrame(window, event.senderFrame)) {
			return;
		}
		if (pendingFrame !== null && event.senderFrame !== pendingFrame) {
			logger.info(`[device-chooser] ${label} selection from a different frame — ignored`);
			return;
		}
		if (!pending) {
			logger.info(`[device-chooser] ${label} selection received with no pending chooser — ignored`);
			return;
		}
		logger.info(`[device-chooser] ${label} selected: ${id || '(cancelled)'}`);
		const callback = pending;
		pending = null;
		pendingFrame = null;
		spec.answer(callback, id);
	};
	ipcMain.on(spec.replyChannel, onReply);

	// Not removed on 'closed': the webContents must not be touched there, and this
	// listener goes with it.
	window.webContents.on('did-start-navigation', (details) => {
		if (!details.isMainFrame || details.isSameDocument || !pending) return;
		const callback = pending;
		pending = null;
		pendingFrame = null;
		logger.info(`[device-chooser] ${label} chooser cancelled by navigation`);
		spec.answer(callback, '');
	});

	window.on('closed', () => {
		ipcMain.removeListener(spec.replyChannel, onReply);
		pending = null;
		pendingFrame = null;
	});

	return {
		open(callback, items) {
			pendingFrame = window.webContents.mainFrame;
			pending = callback;
			send(items);
		},
		update(items) {
			if (pending) send(items);
		},
		isOpen: () => pending !== null,
	};
}
