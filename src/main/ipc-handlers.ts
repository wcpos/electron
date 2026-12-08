import {
	INVOKE_CHANNELS,
	type IpcInvokeChannels,
	type IpcSendChannels,
	SEND_CHANNELS,
} from '../ipc-channels';
import { authPrompt } from './auth-handler';
import { clearDataRequest, onClearData } from './clear-data';
import { httpRequest } from './http-bridge';
import { novuBridge } from './novu';
import { onOpenExternalUrl } from './open-external-url';
import { printEposHttp } from './print-epos-http';
import { onPrintExternalUrl } from './print-external-url';
import { printRawTcp } from './print-raw-tcp';
import { printerDiscovery } from './printer-discovery';
import { purgeLegacyDatabases } from './purge-legacy-databases';
import { printRawSerial, serialDiscovery } from './serial-printer';
import { storageMeasure } from './storage-measure';
import { onTelemetryConsent } from './telemetry-consent';
import { printRawUsb, usbDiscovery, usbQueryModel } from './usb-printer';
import { onWindowColorScheme } from './window';

import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron';

type InvokeChannel = (typeof INVOKE_CHANNELS)[number];
type SendChannel = (typeof SEND_CHANNELS)[number];

export type InvokeHandler<C extends InvokeChannel> = (
	event: IpcMainInvokeEvent,
	req: IpcInvokeChannels[C]['req']
) => Promise<IpcInvokeChannels[C]['res']> | IpcInvokeChannels[C]['res'];

export type SendListener<C extends SendChannel> = (
	event: IpcMainEvent,
	payload: IpcSendChannels[C]
) => void;

/** Registered per BrowserWindow by the device choosers (bluetooth-select.ts, device-select.ts). */
const PER_WINDOW = 'per-window' as const;

/**
 * Main's half of the IPC contract: one handler per channel the preload allows. The mapped
 * type makes a missing handler a compile error, and the object literal's excess-property
 * check refuses a handler for a channel the preload does not allow. Payload validation and
 * sender checks stay inside each handler.
 */
const INVOKE: { [C in InvokeChannel]: InvokeHandler<C> } = {
	'print-raw-tcp': printRawTcp,
	'print-epos-http': printEposHttp,
	'print-raw-usb': printRawUsb,
	'print-raw-serial': printRawSerial,
	'printer-discovery': printerDiscovery,
	'usb-discovery': usbDiscovery,
	'usb-query-model': usbQueryModel,
	'serial-discovery': serialDiscovery,
	'http-request': httpRequest,
	novu: novuBridge,
	'auth:prompt': authPrompt,
	'storage:measure': storageMeasure,
	purgeLegacyDatabases,
	'clearData:request': clearDataRequest,
};

/** The same contract for send channels; the chooser replies are registered per window. */
const SEND: { [C in SendChannel]: SendListener<C> | typeof PER_WINDOW } = {
	clearData: onClearData,
	'print-external-url': onPrintExternalUrl,
	'open-external-url': onOpenExternalUrl,
	'bluetooth-device-selected': PER_WINDOW,
	'serial-port-selected': PER_WINDOW,
	'hid-device-selected': PER_WINDOW,
	'telemetry-consent': onTelemetryConsent,
	'window-color-scheme': onWindowColorScheme,
};

/** Called once from src/index.ts while the main module loads, before any window exists. */
export function registerIpcHandlers(ipc: Pick<IpcMain, 'handle' | 'on'>): void {
	for (const channel of Object.keys(INVOKE) as InvokeChannel[]) {
		ipc.handle(channel, INVOKE[channel] as never);
	}
	for (const channel of Object.keys(SEND) as SendChannel[]) {
		const listener = SEND[channel];
		if (listener !== PER_WINDOW) ipc.on(channel, listener as never);
	}
}
