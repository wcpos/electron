import { openExternalSafely } from './safe-external-url';

import type { SendListener } from './ipc-handlers';

/**
 * IPC handler for opening URLs in the system's default external browser
 * This prevents URLs from opening within the Electron app's webview
 */
export const onOpenExternalUrl: SendListener<'open-external-url'> = (_event, url) => {
	void openExternalSafely(url);
};
