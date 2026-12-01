import { EventEmitter } from 'events';

jest.mock('@whiskeysockets/baileys', () => ({
	__esModule: true,
	default: () => ({ ev: new EventEmitter(), end: jest.fn() }),
	Browsers: { ubuntu: () => [] }, DisconnectReason: { loggedOut: 401, restartRequired: 515 },
	makeCacheableSignalKeyStore: (keys: unknown) => keys,
}));
jest.mock('../../nodes/Bailey/transport/AuthStateStore', () => ({
	sessionDirFromConfig: (root: string, id: string) => root + '/' + id,
	useFileAuthState: async () => ({ creds: { registered: true }, keys: {}, saveCreds: jest.fn() }),
}));

import { BaileyTrigger } from '../../nodes/Bailey/BaileyTrigger.node';

function context(credentials: () => Promise<Record<string, unknown>>, mode = 'trigger') {
	return {
		getCredentials: jest.fn(credentials),
		getNodeParameter: (_: string, fallback: unknown) => fallback,
		getMode: () => mode, emit: jest.fn(), emitError: jest.fn(),
		helpers: { returnJsonArray: (value: unknown) => value },
		logger: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
	};
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

// n8n does not re-run an active trigger when its credential changes. After re-pairing under a new
// session ID the trigger must ask n8n to re-activate it instead of staying on the old session.
it('asks n8n to re-activate the trigger when the credential switches to another session', async () => {
	let sessionId = 'watch-old';
	const ctx = context(async () => ({ sessionId }));
	const { closeFunction } = await BaileyTrigger.prototype.trigger.call(ctx as never);
	await jest.advanceTimersByTimeAsync(60_000);
	expect(ctx.emitError).not.toHaveBeenCalled();

	sessionId = 'watch-new';
	await jest.advanceTimersByTimeAsync(60_000);
	expect(ctx.emitError).toHaveBeenCalledTimes(1);
	expect(String(ctx.emitError.mock.calls[0][0].message)).toMatch(/"watch-new".*re-activat/);

	await jest.advanceTimersByTimeAsync(180_000);
	expect(ctx.emitError).toHaveBeenCalledTimes(1);
	await closeFunction();
});

it('ignores transient credential read failures and stops watching once closed', async () => {
	let fail = false;
	const ctx = context(async () => {
		if (fail) throw new Error('database busy');
		return { sessionId: 'watch-stable' };
	});
	const { closeFunction } = await BaileyTrigger.prototype.trigger.call(ctx as never);
	fail = true;
	await jest.advanceTimersByTimeAsync(60_000);
	expect(ctx.emitError).not.toHaveBeenCalled();
	await closeFunction();
	const reads = ctx.getCredentials.mock.calls.length;
	await jest.advanceTimersByTimeAsync(300_000);
	expect(ctx.getCredentials.mock.calls.length).toBe(reads);
});

it('does not watch credentials for manual test runs', async () => {
	const ctx = context(async () => ({ sessionId: 'watch-manual' }), 'manual');
	const { closeFunction } = await BaileyTrigger.prototype.trigger.call(ctx as never);
	await jest.advanceTimersByTimeAsync(120_000);
	expect(ctx.getCredentials).toHaveBeenCalledTimes(1);
	await closeFunction();
});
