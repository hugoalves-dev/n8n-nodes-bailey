const mockFetchLatest = jest.fn();
jest.mock('@whiskeysockets/baileys', () => ({
	__esModule: true,
	fetchLatestWaWebVersion: (...args: unknown[]) => mockFetchLatest(...args),
	DEFAULT_CONNECTION_CONFIG: { version: [2, 3000, 1] },
}));

import { invalidateWaVersion, parseWaVersion, resetWaVersionCache, resolveWaVersion } from '../../../nodes/Bailey/transport/WaVersion';

describe('resolveWaVersion', () => {
	const env = process.env.BAILEY_WA_VERSION;
	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date('2026-12-01T10:00:00Z'));
		mockFetchLatest.mockReset();
		delete process.env.BAILEY_WA_VERSION;
		resetWaVersionCache();
	});
	afterEach(() => {
		jest.useRealTimers();
		if (env === undefined) delete process.env.BAILEY_WA_VERSION;
		else process.env.BAILEY_WA_VERSION = env;
	});

	it('uses the live WhatsApp Web revision and caches it', async () => {
		mockFetchLatest.mockResolvedValue({ version: [2, 3000, 2000], isLatest: true });
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 2000], source: 'live' });
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 2000], source: 'cache' });
		expect(mockFetchLatest).toHaveBeenCalledTimes(1);
	});

	it('falls back to the bundled version when the live lookup fails', async () => {
		mockFetchLatest.mockResolvedValue({ version: [2, 3000, 1], isLatest: false, error: new Error('blocked') });
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 1], source: 'bundled' });
	});

	it('keeps the last good live version when a refresh fails', async () => {
		mockFetchLatest.mockResolvedValueOnce({ version: [2, 3000, 2000], isLatest: true });
		await resolveWaVersion();
		invalidateWaVersion();
		mockFetchLatest.mockRejectedValueOnce(new Error('offline'));
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 2000], source: 'cache' });
	});

	it('refetches after a version rejection, at most once per minute', async () => {
		mockFetchLatest.mockResolvedValue({ version: [2, 3000, 2000], isLatest: true });
		await resolveWaVersion();
		invalidateWaVersion();
		await resolveWaVersion();
		expect(mockFetchLatest).toHaveBeenCalledTimes(1);
		jest.advanceTimersByTime(60_000);
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 2000], source: 'live' });
		expect(mockFetchLatest).toHaveBeenCalledTimes(2);
		await resolveWaVersion();
		expect(mockFetchLatest).toHaveBeenCalledTimes(2);
	});

	it('honours an explicit override without network access', async () => {
		process.env.BAILEY_WA_VERSION = '2.3000.1234567890';
		await expect(resolveWaVersion()).resolves.toEqual({ version: [2, 3000, 1234567890], source: 'override' });
		expect(mockFetchLatest).not.toHaveBeenCalled();
	});

	it('rejects malformed overrides', () => {
		expect(parseWaVersion('2.3000')).toBeNull();
		expect(parseWaVersion('2.3000.x')).toBeNull();
		expect(parseWaVersion(' 2.3000.5 ')).toEqual([2, 3000, 5]);
	});
});
