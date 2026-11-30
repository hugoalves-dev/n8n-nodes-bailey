import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Counts file-system operations in flight so the store's concurrency bound is observable.
const inFlight = { current: 0, max: 0 };
jest.mock('fs/promises', () => {
	const actual = jest.requireActual('fs/promises');
	const tracked = (fn: (...args: unknown[]) => Promise<unknown>) => async (...args: unknown[]) => {
		inFlight.max = Math.max(inFlight.max, ++inFlight.current);
		try { return await fn(...args); } finally { inFlight.current--; }
	};
	return { ...actual, readFile: tracked(actual.readFile), writeFile: tracked(actual.writeFile), rename: tracked(actual.rename), unlink: tracked(actual.unlink) };
});
jest.mock('@whiskeysockets/baileys', () => ({
	BufferJSON: { replacer: (_key: string, value: unknown) => value, reviver: (_key: string, value: unknown) => value },
	initAuthCreds: () => ({ registered: false }),
}));
import { useFileAuthState } from '../../../nodes/Bailey/transport/AuthStateStore';

// Shape of the batch Baileys writes for each history chunk (storeLIDPNMappings).
function lidMappingBatch(contacts: number, offset = 0) {
	const batch: Record<string, string> = {};
	for (let i = 0; i < contacts; i++) {
		const pn = String(5500000000000 + offset + i);
		const lid = String(100000000000000 + offset + i);
		batch[pn] = lid;
		batch[`${lid}_reverse`] = pn;
	}
	return batch;
}

// Longest gap between 5 ms timer ticks while `work` runs: how long n8n's own timers
// (database pool acquisition, health pings) would have been held up.
async function longestEventLoopStall(work: () => Promise<unknown>) {
	let last = Date.now();
	let longest = 0;
	const timer = setInterval(() => {
		const now = Date.now();
		longest = Math.max(longest, now - last);
		last = now;
	}, 5);
	try {
		await work();
		longest = Math.max(longest, Date.now() - last);
	} finally {
		clearInterval(timer);
	}
	return longest;
}

describe('file auth state I/O during history sync', () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'bailey-auth-io-'));
		inFlight.current = 0;
		inFlight.max = 0;
	});
	afterEach(() => { rmSync(root, { recursive: true, force: true }); });

	it('lets other work run while a key batch is being persisted', async () => {
		const { keys } = await useFileAuthState(join(root, 'session'));
		const order: string[] = [];
		const write = keys.set({ 'lid-mapping': lidMappingBatch(50) } as never).then(() => { order.push('write finished'); });
		setImmediate(() => order.push('other work'));
		await write;
		expect(order).toEqual(['other work', 'write finished']);
	});

	it('does not stall the event loop while persisting a history chunk', async () => {
		const { keys } = await useFileAuthState(join(root, 'session'));
		const contacts = 1500;
		const stall = await longestEventLoopStall(async () => {
			await keys.get('lid-mapping', Object.keys(lidMappingBatch(contacts)));
			await keys.set({ 'lid-mapping': lidMappingBatch(contacts) } as never);
		});
		expect(readdirSync(join(root, 'session'))).toHaveLength(contacts * 2);
		expect(stall).toBeLessThan(250);
	});

	it('bounds concurrent file-system operations so the libuv pool keeps capacity for n8n', async () => {
		const { keys } = await useFileAuthState(join(root, 'session'));
		await keys.set({ 'lid-mapping': lidMappingBatch(200) } as never);
		await keys.get('lid-mapping', Object.keys(lidMappingBatch(200)));
		expect(inFlight.max).toBeGreaterThan(1);
		expect(inFlight.max).toBeLessThanOrEqual(2);
	});

	it('applies overlapping writes to the same key in call order', async () => {
		const { keys } = await useFileAuthState(join(root, 'session'));
		const first = keys.set({ 'lid-mapping': { '5511': 'first' } } as never);
		const second = keys.set({ 'lid-mapping': { '5511': 'second' } } as never);
		const removal = keys.set({ 'lid-mapping': { '5522': 'kept' } } as never);
		await Promise.all([first, second, removal]);
		expect(await keys.get('lid-mapping', ['5511', '5522', 'missing'])).toEqual({ '5511': 'second', '5522': 'kept' });

		await keys.set({ 'lid-mapping': { '5511': null } } as never);
		expect(await keys.get('lid-mapping', ['5511'])).toEqual({});
	});

	it('drops queued writes once the session is invalidated', async () => {
		const state = await useFileAuthState(join(root, 'session'));
		const pending = state.keys.set({ 'lid-mapping': lidMappingBatch(100) } as never);
		state.invalidate();
		await pending;
		await state.saveCreds();
		expect(readdirSync(join(root, 'session')).filter((file) => !file.startsWith('lid-mapping-')).length).toBe(0);
		expect(readdirSync(join(root, 'session')).length).toBeLessThan(200);
	});

	it('stores keys as compact JSON', async () => {
		const { keys } = await useFileAuthState(join(root, 'session'));
		await keys.set({ 'pre-key': { '1': { public: 'a', private: 'b' } } } as never);
		expect(readFileSync(join(root, 'session', 'pre-key-1.json'), 'utf8')).toBe('{"public":"a","private":"b"}');
	});
});
