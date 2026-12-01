// Reconstructed from the published 0.1.2 JavaScript distribution; original TypeScript was unavailable.
// @ts-nocheck
"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
export { getOrCreateConnection, getReadyConnection, repairLoggedOutSession };
export { getReconnectStatus, ReconnectPendingError };
export { waitForConnectionOpen };
export { registerExternalSocket };
export { deregisterSocket };
export { getPoolEntry };
export { subscribeToSession };
export { getSessionSubscriptionStatus };
export { listSessionSubscriptionStatuses };
export { getLastDisconnect };
export { getSessionEnded };
export { SessionLoggedOutError };
const baileys_1 = __importStar(require("@whiskeysockets/baileys"));
const AuthStateStore_1 = require("./AuthStateStore");
const MessageCache_1 = require("./MessageCache");
const ChatArchiveStore_1 = require("./ChatArchiveStore");
const ContactNameStore_1 = require("./ContactNameStore");
const TransportPolicy_1 = require("./TransportPolicy");
const WaVersion_1 = require("./WaVersion");
const PackageInfo_1 = require("./PackageInfo");
// n8n clears require.cache when a community package is installed or updated at runtime, so
// already-active triggers keep the previous module copy while new executions load a fresh one.
// Keep pool state process-wide so every copy sees the same sockets and trigger subscriptions.
const POOL_STATE_KEY = Symbol.for('@hugoalves-dev/n8n-nodes-bailey/connection-pool/v1');
const poolState = globalThis[POOL_STATE_KEY] ??= {
    pool: new Map(),
    pendingConnections: new Map(),
    reconnectTimers: new Map(),
    sessionSubscriptions: new Map(),
};
// Added after v1 shipped: an older module copy may have created poolState without these maps.
poolState.endedSessions ??= new Map();
poolState.sessionsAwaitingRepair ??= new Map();
poolState.lastDisconnects ??= new Map();
poolState.reconnectAttempts ??= new Map();
poolState.reconnectInfo ??= new Map();
poolState.socketGenerations ??= new Map();
const { pool, pendingConnections, reconnectTimers, sessionSubscriptions, endedSessions, lastDisconnects, reconnectAttempts, sessionsAwaitingRepair, reconnectInfo, socketGenerations } = poolState;
// Each loaded copy of this module. The newest one owns the lifecycle: after a runtime package update,
// sockets and reconnects started by an older copy move to the current code without restarting n8n.
const MODULE_COPY = {};
poolState.latest = { copy: MODULE_COPY, getOrCreateConnection };
const isLatestCopy = () => poolState.latest?.copy === MODULE_COPY;
function ownedByOlderCopy(entry) {
    return entry.owner !== MODULE_COPY && isLatestCopy();
}
function canTakeOver(sessionId, entry) {
    return ownedByOlderCopy(entry) && entry.connectionState?.connection !== 'open' && !sessionsAwaitingRepair.has(sessionId);
}
function releaseForTakeover(sessionId, entry) {
    deregisterSocket(sessionId);
    try {
        entry.socket.end(undefined);
    } catch {
        // The old socket may already be closed.
    }
}
const DEFAULT_IDLE_TIMEOUT_MS = 30000;
const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 5 * 60 * 1000;
// Spread retries of several sessions/processes; only ever shortens the delay, never past the cap.
const RECONNECT_JITTER_RATIO = 0.2;
const READY_TIMEOUT_MS = 30000;
const VERSION_REJECTED = 405;
// Marks timers scheduled by this lifecycle. Pool state outlives module reloads, so a timer without it
// belongs to a pre-0.5.4 copy that reconnects with the bundled WA version and never clears a 405.
const OWNED_TIMER = Symbol.for('@hugoalves-dev/n8n-nodes-bailey/reconnect-timer/v2');

// An operation arrived while the session waits for its scheduled reconnect. Connecting now would
// skip the backoff and, on a failing handshake, hammer WhatsApp at the caller's cadence.
class ReconnectPendingError extends Error {
    constructor(details) {
        const code = details.statusCode ?? 'unknown';
        const hint = details.statusCode === VERSION_REJECTED ? ' WhatsApp refused the login (405); this usually means the WhatsApp Web version is outdated.' : '';
        super(`[Bailey] WhatsApp is disconnected (code ${code}) and will reconnect automatically at ${details.nextRetryAt}.${hint} Try again after that.`);
        this.name = 'ReconnectPendingError';
        this.statusCode = details.statusCode ?? null;
        this.nextRetryAt = details.nextRetryAt;
    }
}

class SessionLoggedOutError extends Error {
    constructor(sessionId, details) {
        const detail = details.detail ? `, ${details.detail}` : '';
        super(`[Bailey] WhatsApp session "${sessionId}" was logged out (code ${details.statusCode ?? 'unknown'}${detail}) at ${details.at}. Run Re-Pair Logged-Out Session in Bailey Auth, then re-activate the workflow.`);
        this.name = 'SessionLoggedOutError';
        this.sessionId = sessionId;
        this.details = details;
    }
}
// Identifies one pairing. A new pairing (fresh session directory) always generates a new key.
function credsFingerprint(creds) {
    return creds?.advSecretKey ?? null;
}
function describeDisconnect(lastDisconnect) {
    const error = lastDisconnect?.error;
    const content = Array.isArray(error?.data?.content) ? error.data.content[0] : undefined;
    return {
        statusCode: error?.output?.statusCode ?? null,
        reason: typeof error?.message === 'string' ? error.message : null,
        detail: content?.attrs?.type ?? content?.tag ?? null,
        at: new Date().toISOString(),
    };
}
function getLastDisconnect(sessionId) {
    const details = lastDisconnects.get(sessionId);
    return details ? { ...details } : null;
}
function getSessionEnded(sessionId) {
    const ended = endedSessions.get(sessionId);
    return ended ? { ...ended.details } : null;
}
const AUTHENTICATION_TIMEOUT_MS = 5 * 60 * 1000;
function hasSubscriptions(sessionId) {
    return (sessionSubscriptions.get(sessionId)?.size ?? 0) > 0;
}
function getReconnectStatus(sessionId) {
    const info = reconnectInfo.get(sessionId);
    return {
        attempt: reconnectAttempts.get(sessionId) ?? 0,
        scheduled: reconnectTimers.has(sessionId),
        nextRetryAt: reconnectTimers.has(sessionId) ? info?.nextRetryAt ?? null : null,
        lastInitiator: info?.lastInitiator ?? null,
        lastAttemptAt: info?.lastAttemptAt ?? null,
    };
}

function getSessionSubscriptionStatus(sessionId) {
    const subscriptions = sessionSubscriptions.get(sessionId);
    const socket = pool.get(sessionId)?.socket;
    return { registered: subscriptions?.size ?? 0, bound: socket ? [...(subscriptions ?? [])].filter((subscription) => subscription.socket === socket).length : 0 };
}
// Counts are local to this n8n process: a trigger hosted by another process is not visible here.
function listSessionSubscriptionStatuses() {
    return [...sessionSubscriptions.keys()].map((sessionId) => ({ sessionId, ...getSessionSubscriptionStatus(sessionId) }));
}
async function subscribeToSession(credentials, bind, { onSessionEnded } = {}) {
    const sessionId = credentials.sessionId;
    let subscriptions = sessionSubscriptions.get(sessionId);
    if (!subscriptions) sessionSubscriptions.set(sessionId, subscriptions = new Set());
    const subscription = { bind, cleanup: null, socket: null, onSessionEnded };
    subscriptions.add(subscription);
    try {
        const socket = await getOrCreateConnection(credentials, true);
        if (subscriptions.has(subscription) && subscription.socket !== socket) {
            subscription.socket = socket;
            subscription.cleanup = bind(socket);
        }
    } catch (error) {
        subscriptions.delete(subscription);
        if (!subscriptions.size) sessionSubscriptions.delete(sessionId);
        throw error;
    }
    return () => {
        if (!subscriptions.delete(subscription)) return;
        subscription.cleanup?.();
        if (subscriptions.size) return;
        sessionSubscriptions.delete(sessionId);
        if (sessionsAwaitingRepair.has(sessionId)) return;
        const entry = pool.get(sessionId);
        deregisterSocket(sessionId);
        entry?.socket.end(undefined);
    };
}
function bindSessionSubscriptions(sessionId, socket) {
    for (const subscription of sessionSubscriptions.get(sessionId) ?? []) {
        subscription.cleanup?.();
        subscription.socket = socket;
        subscription.cleanup = subscription.bind(socket);
    }
}
function unbindSessionSubscriptions(sessionId, socket) {
    for (const subscription of sessionSubscriptions.get(sessionId) ?? []) {
        if (subscription.socket !== socket) continue;
        subscription.cleanup?.();
        subscription.cleanup = null;
        subscription.socket = null;
    }
}
// The session will not reconnect by itself (logout or expired pairing). Subscribers must
// surface it, otherwise an active trigger silently stays bound to a dead session.
function notifySessionEnded(sessionId, details) {
    for (const subscription of [...(sessionSubscriptions.get(sessionId) ?? [])]) {
        subscription.onSessionEnded?.(details);
    }
}
function repairLoggedOutSession(credentials) {
    const { sessionId, authDataPath } = credentials;
    const sessionDir = (0, AuthStateStore_1.sessionDirFromConfig)(authDataPath ?? '~/.n8n/baileys', sessionId);
    const repairDir = sessionsAwaitingRepair.get(sessionId);
    if (repairDir && repairDir !== sessionDir) {
        throw new Error('Use the same auth data path to complete re-pairing this session.');
    }
    if (!repairDir) {
        const ended = endedSessions.get(sessionId);
        if (!ended || (ended.sessionDir && ended.sessionDir !== sessionDir) || pool.has(sessionId) || pendingConnections.has(sessionId)) {
            throw new Error('Re-pairing requires a confirmed logout for this session. Use Start Pairing for a new or active session.');
        }
        (0, AuthStateStore_1.clearSessionAuthFiles)(sessionDir);
        deregisterSocket(sessionId);
        sessionsAwaitingRepair.set(sessionId, sessionDir);
        endedSessions.delete(sessionId);
    }
    return getOrCreateConnection(credentials, true, true);
}

async function getOrCreateConnection(credentials, keepAlive = false, allowRepair = false, { initiator } = {}) {
    const { sessionId, messageCacheSize, idleTimeoutSeconds } = credentials;
    if (sessionsAwaitingRepair.has(sessionId) && !allowRepair) {
        throw new Error('[Bailey] Complete re-pairing in Bailey Auth before activating the workflow.');
    }
    let existing = pool.get(sessionId);
    if (existing && canTakeOver(sessionId, existing)) {
        releaseForTakeover(sessionId, existing);
        existing = undefined;
    }
    if (existing) {
        acknowledgeStatusStanzas(existing.socket);
        if (existing.idleTimer)
            clearTimeout(existing.idleTimer);
        existing.keepAlive = existing.keepAlive || keepAlive || hasSubscriptions(sessionId);
        existing.idleTimer = existing.authRegistered && !existing.keepAlive
            ? scheduleIdle(sessionId, (0, TransportPolicy_1.getIdleTimeoutMs)(idleTimeoutSeconds))
            : null;
        existing.lastUsed = Date.now();
        return existing.socket;
    }
    const pending = pendingConnections.get(sessionId);
    if (pending) return pending;
    const scheduledReconnect = reconnectTimers.get(sessionId);
    if (scheduledReconnect) {
        // Operations respect the backoff. Trigger activation and pairing are deliberate and
        // connect now; the attempt counter is kept, so a failure still backs off further.
        if (!keepAlive && !allowRepair && scheduledReconnect[OWNED_TIMER]) {
            throw new ReconnectPendingError({ statusCode: lastDisconnects.get(sessionId)?.statusCode, nextRetryAt: reconnectInfo.get(sessionId)?.nextRetryAt ?? null });
        }
        clearTimeout(scheduledReconnect);
        reconnectTimers.delete(sessionId);
    }
    reconnectInfo.set(sessionId, { ...reconnectInfo.get(sessionId), lastInitiator: initiator ?? (keepAlive ? 'keepAlive' : 'operation'), lastAttemptAt: new Date().toISOString(), nextRetryAt: null });
    const connection = createConnection(credentials, (0, TransportPolicy_1.getIdleTimeoutMs)(idleTimeoutSeconds), messageCacheSize !== null && messageCacheSize !== void 0 ? messageCacheSize : 1000, keepAlive);
    pendingConnections.set(sessionId, connection);
    try {
        return await connection;
    }
    finally {
        pendingConnections.delete(sessionId);
    }
}
// Operations need an authenticated, open socket. Wait (bounded) for the one being established
// instead of sending queries into a handshake, and never start a competing connection.
async function getReadyConnection(credentials, timeoutMs = READY_TIMEOUT_MS) {
    const socket = await getOrCreateConnection(credentials);
    const entry = pool.get(credentials.sessionId);
    if (entry?.socket === socket && entry.connectionState?.connection !== 'open' && !entry.authRegistered) {
        throw new Error('[Bailey] This WhatsApp session is not paired yet. Run Start Pairing in Bailey Auth first.');
    }
    await waitForConnectionOpen(credentials.sessionId, socket, timeoutMs);
    return socket;
}
function acknowledgeStatusStanzas(sock) {
    // rc14 exposes sendMessageAck, but its ordered offline processor is private.
    // ACK at receipt for both live and offline stanzas without touching the message queue.
    if (sock.ws && typeof sock.sendMessageAck === 'function' && !sock.ws.listenerCount('CB:status')) {
        sock.ws.on('CB:status', async (node) => {
            try {
                await sock.sendMessageAck(node);
            } catch {
                console.warn('[Bailey] Could not acknowledge a WhatsApp status stanza.');
            }
        });
    }
}

async function createConnection(credentials, idleTimeoutMs, cacheSize, keepAlive = false) {
    const { sessionId, authDataPath, syncFullHistory, markOnlineOnConnect, browserName, proxyUrl } = credentials;
    // A socket created by an operation must not idle out from under active triggers.
    keepAlive = keepAlive || hasSubscriptions(sessionId);
    const sessionDir = (0, AuthStateStore_1.sessionDirFromConfig)(authDataPath !== null && authDataPath !== void 0 ? authDataPath : '~/.n8n/baileys', sessionId);
    const { creds, keys, saveCreds, invalidate } = await (0, AuthStateStore_1.useFileAuthState)(sessionDir);
    // WhatsApp revoked these credentials. Connecting again only earns another 401 and, when a
    // re-activated trigger does it in a loop, gets the account flagged. Wait for a new pairing.
    const ended = endedSessions.get(sessionId);
    if (ended) {
        if (ended.fingerprint !== null && ended.fingerprint === credsFingerprint(creds)) {
            throw new SessionLoggedOutError(sessionId, ended.details);
        }
        endedSessions.delete(sessionId);
    }
    const messageCache = new MessageCache_1.MessageCache(cacheSize);
    const chatArchiveStore = new ChatArchiveStore_1.ChatArchiveStore(sessionDir);
    const contactNameStore = new ContactNameStore_1.ContactNameStore(sessionDir);
    // Loaded in the background: a disk read must not delay (re)connecting.
    void contactNameStore.load().catch((error) => {
        console.error('[Bailey] Could not load saved contact names:', error);
    });
    const waVersion = await (0, WaVersion_1.resolveWaVersion)();
    const generation = (socketGenerations.get(sessionId) ?? 0) + 1;
    socketGenerations.set(sessionId, generation);
    const socketConfig = {
        ...(waVersion.version ? { version: waVersion.version } : {}),
        auth: {
            creds,
            keys: (0, baileys_1.makeCacheableSignalKeyStore)(keys, undefined),
        },
        browser: baileys_1.Browsers.ubuntu(browserName !== null && browserName !== void 0 ? browserName : 'n8n'),
        syncFullHistory: syncFullHistory !== null && syncFullHistory !== void 0 ? syncFullHistory : false,
        markOnlineOnConnect: markOnlineOnConnect !== null && markOnlineOnConnect !== void 0 ? markOnlineOnConnect : true,
        generateHighQualityLinkPreview: true,
        enableAutoSessionRecreation: true,
        enableRecentMessageCache: true,
        getMessage: async (key) => {
            return messageCache.get(key);
        },
    };
    const validatedProxyUrl = (0, TransportPolicy_1.validateProxyUrl)(proxyUrl);
    if (validatedProxyUrl) {
        try {
            const { HttpsProxyAgent } = await Promise.resolve().then(() => __importStar(require('https-proxy-agent')));
            socketConfig.agent = new HttpsProxyAgent(validatedProxyUrl);
        }
        catch {
            throw new Error('Could not initialize the configured HTTP proxy. Check the proxy URL and package installation.');
        }
    }
    const sock = (0, baileys_1.default)(socketConfig);
    acknowledgeStatusStanzas(sock);
    sock.ev.on('creds.update', () => {
        const active = pool.get(sessionId);
        if (!active || active.socket !== sock) return;
        void Promise.resolve().then(() => saveCreds()).catch(() => {
            console.error('[Bailey] Could not persist WhatsApp credentials; check auth storage permissions.');
        });
    });
    sock.ev.on('creds.update', () => {
        const entry = pool.get(sessionId);
        if (!entry || entry.socket !== sock) return;
        entry.authRegistered = creds.registered === true;
        if (entry.authRegistered && !sessionsAwaitingRepair.has(sessionId)) {
            if (entry.authTimer) clearTimeout(entry.authTimer);
            entry.authTimer = null;
            if (!entry.keepAlive && !entry.idleTimer) entry.idleTimer = scheduleIdle(sessionId, idleTimeoutMs);
        }
    });
    sock.ev.on('messages.upsert', ({ messages }) => {
        const entry = pool.get(sessionId);
        if (entry?.socket === sock && messages.length) entry.lastInboundMessageAt = new Date().toISOString();
        for (const msg of messages) {
            if (msg.key && msg.message) {
                messageCache.set(msg.key, msg.message);
            }
        }
    });
    // Store archive metadata even when no Trigger is listening, including history chunks
    // arriving before a workflow subscribes. Never store entire history message payloads.
    for (const event of ['chats.upsert', 'chats.update', 'chats.delete', 'messaging-history.set']) {
        sock.ev.on(event, (data) => {
            const active = pool.get(sessionId);
            if (!active || active.socket !== sock) return;
            void chatArchiveStore.record(event, data).catch((error) => {
                console.error('[Bailey] Could not persist chat archive state:', error);
            });
        });
    }
    // Address-book names arrive mostly during the initial sync, possibly before any trigger subscribes.
    for (const event of ['contacts.upsert', 'contacts.update', 'messaging-history.set']) {
        sock.ev.on(event, (data) => {
            const active = pool.get(sessionId);
            if (!active || active.socket !== sock) return;
            void contactNameStore.record(event, data).catch((error) => {
                console.error('[Bailey] Could not persist contact names:', error);
            });
        });
    }
    let initialConnectionState = {};
    sock.ev.on('connection.update', (update) => {
        var _a, _b, _c;
        initialConnectionState = { ...initialConnectionState, ...update };
        const entry = pool.get(sessionId);
        // Ignore events from replaced sockets.
        if (!entry || entry.socket !== sock) return;
        entry.connectionState = { ...entry.connectionState, ...update };
        const { connection, lastDisconnect } = update;
        if (connection === 'open') {
            reconnectAttempts.delete(sessionId);
            console.info(`[Bailey] WhatsApp connection open (WA ${formatVersion(waVersion)}, socket #${generation}).`);
            // Baileys v7 can leave registered=false after QR pairing even when
            // CB:success confirms the login. QR/isNewLogin alone is insufficient.
            if (!creds.registered) {
                creds.registered = true;
                // Persist the auth object used by this socket for future reconnects.
                void Promise.resolve().then(() => saveCreds()).catch(() => {
                    console.error('[Bailey] Could not persist authenticated session; check auth storage permissions.');
                });
            }
            entry.authRegistered = true;
            entry.connectionOpenedAt = new Date().toISOString();
            if (sessionsAwaitingRepair.delete(sessionId)) bindSessionSubscriptions(sessionId, sock);
            if (entry.authTimer) clearTimeout(entry.authTimer);
            entry.authTimer = null;
            if (!entry.keepAlive && !entry.idleTimer) {
                entry.idleTimer = scheduleIdle(sessionId, idleTimeoutMs);
            }
        }
        if (connection === 'close') {
            const currentEntry = pool.get(sessionId);
            if (!currentEntry || currentEntry.socket !== sock) return;
            if (currentEntry && currentEntry.authTimer) clearTimeout(currentEntry.authTimer);
            if (currentEntry.idleTimer) clearTimeout(currentEntry.idleTimer);
            unbindSessionSubscriptions(sessionId, sock);
            const statusCode = (_b = (_a = lastDisconnect === null || lastDisconnect === void 0 ? void 0 : lastDisconnect.error) === null || _a === void 0 ? void 0 : _a.output) === null || _b === void 0 ? void 0 : _b.statusCode;
            const awaitingRepair = sessionsAwaitingRepair.has(sessionId);
            const pairingRestart = statusCode === baileys_1.DisconnectReason.restartRequired
                && !reconnectAttempts.has(sessionId);
            const shouldReconnect = statusCode !== baileys_1.DisconnectReason.loggedOut
                && !currentEntry.authenticationTimedOut
                && (!awaitingRepair || pairingRestart);
            const disconnect = describeDisconnect(lastDisconnect);
            lastDisconnects.set(sessionId, { ...disconnect, loggedOut: statusCode === baileys_1.DisconnectReason.loggedOut, waVersion: formatVersion(waVersion), waVersionSource: waVersion.source, socketGeneration: generation, opened: !!currentEntry.connectionOpenedAt });
            // A login refused with 405 is how WhatsApp retires old WA Web revisions: look it up again.
            if (statusCode === VERSION_REJECTED && !currentEntry.connectionOpenedAt) (0, WaVersion_1.invalidateWaVersion)();
            if (shouldReconnect) {
                pool.delete(sessionId);
                scheduleReconnect(credentials, currentEntry.keepAlive, awaitingRepair);
            }
            else {
                pool.delete(sessionId);
                reconnectAttempts.delete(sessionId);
                if (statusCode === baileys_1.DisconnectReason.loggedOut) {
                    // Must be recorded before subscribers hear about it: n8n re-activates the trigger
                    // synchronously from emitError, and that activation has to be refused.
                    invalidate?.();
                    sessionsAwaitingRepair.delete(sessionId);
                    endedSessions.set(sessionId, { fingerprint: credsFingerprint(creds), details: disconnect, sessionDir });
                }
                if (awaitingRepair && statusCode !== baileys_1.DisconnectReason.loggedOut) return;
                notifySessionEnded(sessionId, {
                    statusCode,
                    reason: currentEntry.authenticationTimedOut ? 'authenticationTimedOut' : 'loggedOut',
                    detail: disconnect.detail,
                });
            }
        }
    });
    const entry = {
        socket: sock,
        messageCache,
        chatArchiveStore,
        contactNameStore,
        lastUsed: Date.now(),
        idleTimer: creds.registered && !keepAlive ? scheduleIdle(sessionId, idleTimeoutMs) : null,
        authTimer: !creds.registered || sessionsAwaitingRepair.has(sessionId) ? scheduleAuthTimeout(sessionId, sock) : null,
        sessionId,
        connectionState: { ...initialConnectionState },
        authRegistered: creds.registered === true,
        authenticationTimedOut: false,
        pairingState: { requested: false },
        keepAlive,
        socketGeneration: generation,
        waVersion: formatVersion(waVersion),
        owner: MODULE_COPY,
        packageVersion: PackageInfo_1.packageVersion,
        credentials,
    };
    pool.set(sessionId, entry);
    if (!sessionsAwaitingRepair.has(sessionId)) bindSessionSubscriptions(sessionId, sock);
    return sock;
}
function formatVersion(waVersion) {
    return waVersion?.version ? `${waVersion.version.join('.')} (${waVersion.source})` : 'default';
}
// The single retry path per session. Closes without an open in between back off exponentially
// (an open resets the counter); a creation that fails before any socket exists schedules the next
// attempt too, so the chain never silently stops.
function scheduleReconnect(credentials, keepAlive, awaitingRepair) {
    const { sessionId } = credentials;
    const previousTimer = reconnectTimers.get(sessionId);
    if (previousTimer) clearTimeout(previousTimer);
    const attempt = reconnectAttempts.get(sessionId) ?? 0;
    reconnectAttempts.set(sessionId, attempt + 1);
    const ceiling = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** attempt, RECONNECT_MAX_DELAY_MS);
    const delay = Math.round(ceiling * (1 - RECONNECT_JITTER_RATIO * Math.random()));
    const nextRetryAt = new Date(Date.now() + delay).toISOString();
    reconnectInfo.set(sessionId, { ...reconnectInfo.get(sessionId), nextRetryAt });
    const code = lastDisconnects.get(sessionId)?.statusCode ?? 'unknown';
    console.warn(`[Bailey] WhatsApp disconnected (code ${code}); reconnect attempt ${attempt + 1} in ${Math.round(delay / 1000)}s.`);
    const t = setTimeout(() => {
        reconnectTimers.delete(sessionId);
        if (pool.has(sessionId) || pendingConnections.has(sessionId)) return;
        const hadSubscriptions = sessionSubscriptions.has(sessionId);
        const connect = poolState.latest?.getOrCreateConnection ?? getOrCreateConnection;
        connect(credentials, keepAlive, awaitingRepair, { initiator: 'timer' }).then((socket) => {
            // The last trigger may have been deactivated while auth state was loading.
            if (!awaitingRepair && hadSubscriptions && !sessionSubscriptions.has(sessionId) && pool.get(sessionId)?.socket === socket) {
                deregisterSocket(sessionId);
                socket.end(undefined);
            }
        }).catch((error) => {
            if (error instanceof SessionLoggedOutError || pool.has(sessionId) || pendingConnections.has(sessionId) || reconnectTimers.has(sessionId)) return;
            if (hadSubscriptions && !sessionSubscriptions.has(sessionId)) return;
            if (awaitingRepair && !sessionsAwaitingRepair.has(sessionId)) return;
            console.error(`[Bailey] Could not start the WhatsApp reconnect: ${error instanceof Error ? error.message : 'unknown error'}`);
            scheduleReconnect(credentials, keepAlive, awaitingRepair);
        });
    }, delay);
    t[OWNED_TIMER] = true;
    reconnectTimers.set(sessionId, t);
    t.unref?.();
}
function scheduleIdle(sessionId, timeoutMs) {
    if (timeoutMs === undefined) return null;
    var _a;
    const effectiveTimeout = timeoutMs > 0 ? timeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
    const t = setTimeout(() => {
        const entry = pool.get(sessionId);
        if (entry) {
            entry.socket.end(undefined);
            if (entry.authTimer) clearTimeout(entry.authTimer);
            pool.delete(sessionId);
        }
    }, effectiveTimeout);
    (_a = t.unref) === null || _a === void 0 ? void 0 : _a.call(t);
    return t;
}
function scheduleAuthTimeout(sessionId, socket) {
    const timer = setTimeout(() => {
        const entry = pool.get(sessionId);
        if (!entry || entry.socket !== socket || (entry.authRegistered && !sessionsAwaitingRepair.has(sessionId))) return;
        entry.authenticationTimedOut = true;
        socket.end(undefined);
    }, AUTHENTICATION_TIMEOUT_MS);
    timer.unref === null || timer.unref === void 0 ? void 0 : timer.unref();
    return timer;
}
function registerExternalSocket(sessionId, sock, messageCache, authCreds, idleTimeoutMs) {
    const existing = pool.get(sessionId);
    if (existing) {
        return existing.socket;
    }
    pool.set(sessionId, {
        socket: sock,
        messageCache,
        lastUsed: Date.now(),
        idleTimer: authCreds && authCreds.registered === true ? scheduleIdle(sessionId, idleTimeoutMs) : null,
        sessionId,
        connectionState: {},
        authRegistered: authCreds === null || authCreds === void 0 ? false : authCreds.registered === true,
        authTimer: authCreds && authCreds.registered !== true ? scheduleAuthTimeout(sessionId, sock) : null,
        authenticationTimedOut: false,
        pairingState: { requested: false },
    });
    sock.ev.on('creds.update', () => {
        const entry = pool.get(sessionId);
        if (!entry || !authCreds) return;
        entry.authRegistered = authCreds.registered === true;
        if (entry.authRegistered && entry.authTimer) {
            clearTimeout(entry.authTimer);
            entry.authTimer = null;
            if (!entry.keepAlive && !entry.idleTimer) entry.idleTimer = scheduleIdle(sessionId, idleTimeoutMs);
        }
    });
    return sock;
}
function deregisterSocket(sessionId) {
    const reconnectTimer = reconnectTimers.get(sessionId);
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimers.delete(sessionId);
    }
    const entry = pool.get(sessionId);
    if (entry) {
        if (entry.idleTimer)
            clearTimeout(entry.idleTimer);
        if (entry.authTimer)
            clearTimeout(entry.authTimer);
        pool.delete(sessionId);
    }
}
async function waitForConnectionOpen(sessionId, socket, timeoutMs = 60000) {
    const entry = pool.get(sessionId);
    if (!entry || entry.socket !== socket) {
        throw new Error('WhatsApp connection is not available in the connection pool.');
    }
    if (entry.connectionState.connection === 'open') return;

    await new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            clearTimeout(timer);
            socket.ev.off('connection.update', onUpdate);
        };
        const finish = (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error);
            else resolve();
        };
        const onUpdate = (update) => {
            if (update.connection === 'open') {
                finish();
            } else if (update.connection === 'close') {
                const statusCode = update.lastDisconnect?.error?.output?.statusCode;
                const hint = statusCode === VERSION_REJECTED ? ' WhatsApp refused the login; this usually means the WhatsApp Web version is outdated. Bailey looks up the current version on the next attempt.' : '';
                finish(new Error('WhatsApp connection closed before opening (code ' + (statusCode ?? 'unknown') + ').' + hint));
            }
        };
        const timer = setTimeout(() => {
            finish(new Error('Timed out after ' + timeoutMs + ' ms waiting for WhatsApp connection to open.'));
        }, timeoutMs);

        socket.ev.on('connection.update', onUpdate);

        // Recheck after subscribing to close the race between the first state read
        // and listener registration.
        const currentEntry = pool.get(sessionId);
        if (currentEntry?.socket !== socket) {
            finish(new Error('WhatsApp connection was replaced before opening.'));
        } else if (currentEntry.connectionState.connection === 'open') {
            finish();
        }
    });
}
function getPoolEntry(sessionId) {
    return pool.get(sessionId);
}
// A freshly loaded copy takes over sessions an older copy left disconnected, so a package update
// recovers them without waiting for the next action. Entries from before 0.5.7 carry no credentials;
// the next action or trigger activation takes those over instead.
for (const [sessionId, entry] of pool) {
    if (!entry.credentials || !canTakeOver(sessionId, entry)) continue;
    setTimeout(() => {
        const current = pool.get(sessionId);
        if (current !== entry || !canTakeOver(sessionId, entry)) return;
        getOrCreateConnection(entry.credentials, entry.keepAlive).catch((error) => {
            console.error(`[Bailey] Could not move the WhatsApp session to the updated package: ${error instanceof Error ? error.message : 'unknown error'}`);
        });
    }, 0).unref?.();
}
