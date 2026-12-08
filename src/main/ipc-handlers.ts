import { INVOKE_CHANNELS, type IpcInvokeChannels } from '../ipc-channels';
import { authPrompt } from './auth-handler';
import { clearDataRequest } from './clear-data';
import { httpRequest } from './http-bridge';
import { novuBridge } from './novu';
import { printEposHttp } from './print-epos-http';
import { printRawTcp } from './print-raw-tcp';
import { printerDiscovery } from './printer-discovery';
import { purgeLegacyDatabases } from './purge-legacy-databases';
import { printRawSerial, serialDiscovery } from './serial-printer';
import { storageMeasure } from './storage-measure';
import { printRawUsb, usbDiscovery, usbQueryModel } from './usb-printer';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';

type InvokeChannel = (typeof INVOKE_CHANNELS)[number];

export type InvokeHandler<C extends InvokeChannel> = (
	event: IpcMainInvokeEvent,
	req: IpcInvokeChannels[C]['req']
) => Promise<IpcInvokeChannels[C]['res']> | IpcInvokeChannels[C]['res'];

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

/** Called once from src/index.ts while the main module loads, before any window exists. */
export function registerIpcHandlers(ipc: Pick<IpcMain, 'handle'>): void {
	for (const channel of Object.keys(INVOKE) as InvokeChannel[]) {
		ipc.handle(channel, INVOKE[channel] as never);
	}
}
