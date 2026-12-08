/* eslint import/prefer-default-export: off, import/no-mutable-exports: off */
import fs from 'fs';

export const isDevelopment = process.env.NODE_ENV === 'development';

export const isMac = process.platform === 'darwin';
export const isWindows = process.platform === 'win32';

/**
 *
 */
export const createDir = (path: string): void => {
	if (fs.existsSync(path)) {
		return;
	}

	fs.mkdirSync(path);
};
