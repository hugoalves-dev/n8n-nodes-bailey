import { EventEmitter } from 'events';

type FakeSocket = { ev: EventEmitter; end: jest.Mock };
const sockets: FakeSocket[] = [];
const mockConfigs: Array<{ version?: number[] }> = [];
const mockAuthState = jest.fn();
const mockInvalidate = jest.fn();

jest.mock('@whiskeysockets/baileys', () => ({
	__esModule: true,
	default: (config: { version?: number[] }) => {
		mockConfigs.push(config);
		const socket = { ev: new EventEmitter(), end: jest.fn() };
		sockets.push(socket);
		return socket;
	},
	Browsers: { ubuntu: () => [] },
	DisconnectReason: { loggedOut: 401, restartRequired: 515 },
	makeCacheableSignalKeyStore: (keys: unknown) => keys,
}));
jest.mock('../../../nodes/Bailey/transport/AuthStateStore', () => ({
	sessionDirFromConfig: (_root: string, id: string) => `/tmp/${id}`,
	useFileAuthState: (...args: unknown[]) => mockAuthState(...args),
}));
jest.mock('../../../nodes/Bailey/transport/WaVersion', () => ({
	resolveWaVersion: async () => ({ version: [2, 3000, 42], source: 'live' }),
	invalidateWaVersion: () => mockInvalidate(),
}));

import {
	deregisterSocket,
	getLastDisconnect,
	getOrCreateConnection,
	getPoolEntry,
	getReadyConnection,
	getReconnectStatus,
	getSessionSubscriptionStatus,
	ReconnectPendingError,
	subscribeToSession,
} from '../../../nodes/Bailey/transport/ConnectionPool';

const latest = () => sockets[sockets.length - 1];
const close = (socket: FakeSocket, statusCode: number) =>
	socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } });
const open = (socket: FakeSocket) => socket.ev.emit('connection.update', { connection: 'open' });

let id = 0;
let credentials: { sessionId: string; idleTimeoutSeconds?: number };

beforeEach(() => {
	jest.useFakeTimers();
	jest.spyOn(Math, 'random').mockReturnValue(0);
	jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	jest.spyOn(console, 'info').mockImplementation(() => undefined);
	jest.spyOn(console, 'error').mockImplementation(() => undefined);
	mockAuthState.mockReset().mockImplementation(async () => ({ creds: { registered: true }, keys: {}, saveCreds: jest.fn() }));
	mockInvalidate.mockReset();
	credentials = { sessionId: `reconnect-${++id}` };
});
afterEach(() => {
	deregisterSocket(credentials.sessionId);
	jest.restoreAllMocks();
	jest.useRealTimers();
});

it('passes the resolved WA Web version to Baileys', async () => {
	await getOrCreateConnection(credentials as never, true);
	expect(mockConfigs[mockConfigs.length - 1].version).toEqual([2, 3000, 42]);
	expect(getPoolEntry(credentials.sessionId)?.waVersion).toBe('2.3000.42 (live)');
});

it('backs off exponentially on repeated 405 handshakes and refreshes the WA version', async () => {
	await getOrCreateConnection(credentials as never, true);
	const created = sockets.length;
	for (const delay of [3000, 6000, 12000]) {
		close(latest(), 405);
		expect(getReconnectStatus(credentials.sessionId)).toMatchObject({ scheduled: true });
		await jest.advanceTimersByTimeAsync(delay - 1);
		const before = sockets.length;
		await jest.advanceTimersByTimeAsync(1);
		expect(sockets.length).toBe(before + 1);
	}
	expect(sockets.length).toBe(created + 3);
	expect(mockInvalidate).toHaveBeenCalledTimes(3);
	expect(getLastDisconnect(credentials.sessionId)).toMatchObject({ statusCode: 405, loggedOut: false, opened: false, waVersion: '2.3000.42 (live)' });
	expect(getReconnectStatus(credentials.sessionId)).toMatchObject({ attempt: 3, lastInitiator: 'timer' });
});

it('recovers after a 503 and rebinds each subscription exactly once', async () => {
	const bind = jest.fn(() => () => undefined);
	const release = await subscribeToSession(credentials as never, bind);
	open(latest());
	close(latest(), 503);
	expect(getSessionSubscriptionStatus(credentials.sessionId)).toEqual({ registered: 1, bound: 0 });
	await jest.advanceTimersByTimeAsync(3000);
	open(latest());
	expect(bind).toHaveBeenCalledTimes(2);
	expect(getSessionSubscriptionStatus(credentials.sessionId)).toEqual({ registered: 1, bound: 1 });
	expect(getReconnectStatus(credentials.sessionId)).toMatchObject({ attempt: 0, scheduled: false });
	release();
});

it('refuses operations during the reconnect cooldown without starting a competing socket', async () => {
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 405);
	const count = sockets.length;
	const attempt = getOrCreateConnection(credentials as never);
	await expect(attempt).rejects.toBeInstanceOf(ReconnectPendingError);
	await expect(getOrCreateConnection(credentials as never)).rejects.toThrow(/code 405.*reconnect automatically/);
	expect(sockets.length).toBe(count);
	expect(getReconnectStatus(credentials.sessionId).scheduled).toBe(true);
	await jest.advanceTimersByTimeAsync(3000);
	expect(sockets.length).toBe(count + 1);
});

it('lets concurrent operations share the reconnecting socket and wait for open', async () => {
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 503);
	await jest.advanceTimersByTimeAsync(3000);
	const count = sockets.length;
	const first = getReadyConnection(credentials as never, 10000);
	const second = getReadyConnection(credentials as never, 10000);
	await Promise.resolve();
	open(latest());
	await expect(Promise.all([first, second])).resolves.toEqual([latest(), latest()]);
	expect(sockets.length).toBe(count);
});

it('reports a 405 handshake clearly to an operation waiting for readiness', async () => {
	const ready = getReadyConnection(credentials as never, 10000);
	await jest.advanceTimersByTimeAsync(0);
	close(latest(), 405);
	await expect(ready).rejects.toThrow(/code 405\).*WhatsApp Web version is outdated/);
});

it('keeps retrying when creating the reconnect socket fails before a socket exists', async () => {
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 503);
	const count = sockets.length;
	mockAuthState.mockRejectedValueOnce(new Error('disk busy'));
	await jest.advanceTimersByTimeAsync(3000);
	expect(sockets.length).toBe(count);
	expect(getReconnectStatus(credentials.sessionId)).toMatchObject({ scheduled: true, attempt: 2 });
	await jest.advanceTimersByTimeAsync(6000);
	expect(sockets.length).toBe(count + 1);
});

it('keeps an operation-created socket alive while triggers are subscribed', async () => {
	const release = await subscribeToSession({ ...credentials, idleTimeoutSeconds: 1 } as never, () => () => undefined);
	deregisterSocket(credentials.sessionId);
	await getOrCreateConnection({ ...credentials, idleTimeoutSeconds: 1 } as never);
	expect(getPoolEntry(credentials.sessionId)?.keepAlive).toBe(true);
	expect(getPoolEntry(credentials.sessionId)?.idleTimer).toBeNull();
	release();
});

it('does not reconnect after a confirmed 401 logout', async () => {
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 401);
	const count = sockets.length;
	await jest.advanceTimersByTimeAsync(600000);
	expect(sockets.length).toBe(count);
	expect(getReconnectStatus(credentials.sessionId).scheduled).toBe(false);
});

it('keeps escalating the backoff when a trigger activation connects during cooldown', async () => {
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 405);
	await getOrCreateConnection(credentials as never, true);
	close(latest(), 405);
	expect(getReconnectStatus(credentials.sessionId).attempt).toBe(2);
	const count = sockets.length;
	await jest.advanceTimersByTimeAsync(5999);
	expect(sockets.length).toBe(count);
	await jest.advanceTimersByTimeAsync(1);
	expect(sockets.length).toBe(count + 1);
});

it('takes over a reconnect timer scheduled by a pre-upgrade module copy', async () => {
	// Before 0.5.4 the timer reconnected with the bundled WA version, so a 405 loop it owns never
	// recovers. An unmarked timer in the shared pool state must not block the upgraded code.
	const state = (globalThis as Record<symbol, { reconnectTimers: Map<string, unknown> }>)[
		Symbol.for('@hugoalves-dev/n8n-nodes-bailey/connection-pool/v1')
	];
	const legacyCallback = jest.fn();
	state.reconnectTimers.set(credentials.sessionId, setTimeout(legacyCallback, 300000));
	const count = sockets.length;
	const ready = getReadyConnection(credentials as never, 10000);
	await jest.advanceTimersByTimeAsync(0);
	expect(sockets.length).toBe(count + 1);
	open(latest());
	await expect(ready).resolves.toBe(latest());
	await jest.advanceTimersByTimeAsync(300000);
	expect(legacyCallback).not.toHaveBeenCalled();
});
