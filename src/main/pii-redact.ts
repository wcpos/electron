// Patterns: `./redact.ts` is a byte copy of wcpos/monorepo packages/utils/src/logger/redact.ts,
// checked by scripts/check-monorepo-drift.mjs. Do not edit it here; copy the monorepo file over it.
// Walkers: electron's subset of the monorepo's sentry-core.ts. They deliberately differ (no
// unscrubbable/symbol/function cases) because sentry-filters.ts drops a throwing event whole.
import { redactPersonalData } from './redact';

export { redactPersonalData };

const QUERY_VALUE = /([?&][^=&#\s]{1,64}=)([^&#\s]{1,2048})/g;

function scrubQueryValues(text: string): string {
	return text.replace(QUERY_VALUE, (match, key: string, value: string) => {
		let decoded: string;
		try {
			decoded = decodeURIComponent(value.replace(/\+/g, ' '));
		} catch {
			return match;
		}
		const scrubbed = redactPersonalData(key + decoded);
		return scrubbed === key + decoded ? match : scrubbed;
	});
}

export function scrubPii(value: string): string {
	return redactPersonalData(scrubQueryValues(value));
}

const PHONE_KEY = /phone|tel|mobile/i;
const MAX_SCRUB_DEPTH = 10;

export function scrubPiiValues(value: unknown, ancestors: object[] = []): unknown {
	if (typeof value === 'string') return scrubPii(value);
	if (value === null || typeof value !== 'object') return value;
	if (ancestors.includes(value)) return '[Circular]';
	if (ancestors.length >= MAX_SCRUB_DEPTH) return '[Depth]';
	const next = [...ancestors, value];
	if (value instanceof Error) {
		return {
			name: scrubPii(value.name),
			message: scrubPii(value.message),
			...(typeof value.stack === 'string' ? { stack: scrubPii(value.stack) } : {}),
		};
	}
	if (Array.isArray(value)) return value.map((item) => scrubPiiValues(item, next));
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			key,
			typeof item === 'string' && PHONE_KEY.test(key) ? '[PHONE]' : scrubPiiValues(item, next),
		])
	);
}
