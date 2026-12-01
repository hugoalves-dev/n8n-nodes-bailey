import * as baileys from '@whiskeysockets/baileys';

// WhatsApp rejects logins from WA Web revisions it has retired with `<failure reason="405">`.
// Baileys bakes a revision in at publish time, so a release ages out without any code change here.
// Resolve the revision web.whatsapp.com currently serves; fall back to the last good one, then to
// the bundled one. BAILEY_WA_VERSION ("2.3000.<revision>") pins it when the lookup is unavailable.

export type WaVersion = [number, number, number];
export type WaVersionSource = 'override' | 'live' | 'cache' | 'bundled';

const LIVE_TTL_MS = 6 * 60 * 60 * 1000;
const MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

const STATE_KEY = Symbol.for('@hugoalves-dev/n8n-nodes-bailey/wa-version/v1');
type State = { live: WaVersion | null; fetchedAt: number; stale: boolean; inflight: Promise<boolean> | null };
const state: State = ((globalThis as Record<symbol, unknown>)[STATE_KEY] ??= {
	live: null,
	fetchedAt: 0,
	stale: false,
	inflight: null,
}) as State;

export function parseWaVersion(value: unknown): WaVersion | null {
	if (typeof value !== 'string') return null;
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function bundledVersion(): WaVersion | null {
	const version = (baileys as { DEFAULT_CONNECTION_CONFIG?: { version?: unknown } }).DEFAULT_CONNECTION_CONFIG?.version;
	return Array.isArray(version) && version.length === 3 ? (version as WaVersion) : null;
}

async function refresh(): Promise<boolean> {
	const fetchLatest = (baileys as { fetchLatestWaWebVersion?: (init?: RequestInit) => Promise<{ version: WaVersion; isLatest: boolean }> }).fetchLatestWaWebVersion;
	state.fetchedAt = Date.now();
	if (typeof fetchLatest !== 'function') return false;
	try {
		const result = await fetchLatest({ signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		if (!result?.isLatest || !Array.isArray(result.version)) return false;
		state.live = result.version;
		state.stale = false;
		return true;
	} catch {
		return false;
	}
}

export async function resolveWaVersion(): Promise<{ version: WaVersion | null; source: WaVersionSource }> {
	const override = parseWaVersion(process.env.BAILEY_WA_VERSION);
	if (override) return { version: override, source: 'override' };

	const age = Date.now() - state.fetchedAt;
	const due = age >= (state.live && !state.stale ? LIVE_TTL_MS : MIN_REFRESH_INTERVAL_MS);
	let fetched = false;
	if (due) {
		state.inflight ??= refresh().finally(() => { state.inflight = null; });
		fetched = await state.inflight;
	}
	if (state.live) return { version: state.live, source: fetched ? 'live' : 'cache' };
	return { version: bundledVersion(), source: 'bundled' };
}

// Called after WhatsApp refuses the login with 405 so the next attempt looks the revision up again.
export function invalidateWaVersion(): void {
	state.stale = true;
}

export function resetWaVersionCache(): void {
	state.live = null;
	state.fetchedAt = 0;
	state.stale = false;
	state.inflight = null;
}
