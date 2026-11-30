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
export { useFileAuthState, clearSessionAuthFiles };
export { sessionDirFromConfig };
const fs = __importStar(require("fs"));
const fsPromises = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
const baileys_1 = require("@whiskeysockets/baileys");
// These are the Signal key namespaces written by Baileys rc14 and previous versions.
const authKeyFile = /^(?:pre-key|session|sender-key|app-state-sync-key|app-state-sync-version|lid-mapping|device-list|tctoken|identity-key)-.+\.json(?:\.tmp)?$/;

function clearSessionAuthFiles(sessionDir) {
    if (!fs.existsSync(sessionDir)) return;
    if (!fs.lstatSync(sessionDir).isDirectory()) {
        throw new Error('The WhatsApp session path must be a directory.');
    }
    const files = fs.readdirSync(sessionDir);
    for (const file of files) {
        if (file === 'creds.json.tmp' || authKeyFile.test(file)) fs.unlinkSync(path.join(sessionDir, file));
    }
    // Keep the revoked credential in place if deleting a key fails partway through.
    if (files.includes('creds.json')) fs.unlinkSync(path.join(sessionDir, 'creds.json'));
}

// Baileys persists thousands of keys per history chunk (LID mappings) and per pairing (pre-keys).
// Every operation is asynchronous so n8n's event loop keeps serving its database pool and HTTP
// server, and at most this many run at once so the libuv thread pool, which n8n shares for DNS
// lookups and other file work, stays available.
const AUTH_STORE_IO_CONCURRENCY = 2;

async function mapWithConcurrency(items, limit, task) {
    let next = 0;
    const worker = async () => {
        while (next < items.length) await task(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function useFileAuthState(sessionDir) {
    let invalidated = false;
    // Writes are applied in call order, so a later value for a key never loses to an earlier one.
    let writeQueue = Promise.resolve();
    const enqueueWrite = (work) => {
        const result = writeQueue.then(work);
        writeQueue = result.catch(() => undefined);
        return result;
    };
    await fsPromises.mkdir(sessionDir, { recursive: true });
    const credsFile = path.join(sessionDir, 'creds.json');
    const fixKeys = (obj) => {
        if (!obj || typeof obj !== 'object')
            return obj;
        if (Array.isArray(obj))
            return obj.map(fixKeys);
        const result = {};
        for (const [k, v] of Object.entries(obj)) {
            result[k] = fixKeys(v);
        }
        return result;
    };
    const readJSON = async (filePath) => {
        try {
            const raw = await fsPromises.readFile(filePath, { encoding: 'utf8' });
            return JSON.parse(raw, baileys_1.BufferJSON.reviver);
        }
        catch {
            return null;
        }
    };
    // Each write is atomic (temporary file + rename). Writes are queued, so a key never has two
    // writers sharing its temporary file. Writes queued before invalidate() are dropped.
    const writeJSON = async (filePath, data) => {
        if (invalidated) return;
        const tmp = filePath + '.tmp';
        await fsPromises.writeFile(tmp, JSON.stringify(data, baileys_1.BufferJSON.replacer), { encoding: 'utf8' });
        await fsPromises.rename(tmp, filePath);
    };
    const removeFile = async (filePath) => {
        if (invalidated) return;
        await fsPromises.unlink(filePath).catch((error) => {
            if (error.code !== 'ENOENT') throw error;
        });
    };
    const creds = (await readJSON(credsFile)) ?? (0, baileys_1.initAuthCreds)();
    const saveCreds = () => enqueueWrite(() => writeJSON(credsFile, creds));
    const keys = {
        async get(type, ids) {
            const data = {};
            await mapWithConcurrency(ids, AUTH_STORE_IO_CONCURRENCY, async (id) => {
                const value = await readJSON(path.join(sessionDir, `${type}-${id}.json`));
                if (value != null) {
                    data[id] = type === 'app-state-sync-key' ? fixKeys(value) : value;
                }
            });
            return data;
        },
        set(data) {
            const entries = [];
            for (const [type, values] of Object.entries(data)) {
                if (!values) continue;
                for (const [id, value] of Object.entries(values)) {
                    entries.push([path.join(sessionDir, `${type}-${id}.json`), value]);
                }
            }
            return enqueueWrite(() => mapWithConcurrency(entries, AUTH_STORE_IO_CONCURRENCY, ([filePath, value]) => (
                value == null ? removeFile(filePath) : writeJSON(filePath, value)
            )));
        },
        clear() {
            return enqueueWrite(async () => {
                if (invalidated) return;
                const files = (await fsPromises.readdir(sessionDir)).filter((file) => authKeyFile.test(file));
                await mapWithConcurrency(files, AUTH_STORE_IO_CONCURRENCY, (file) => removeFile(path.join(sessionDir, file)));
            });
        },
    };
    return { creds, keys, saveCreds, invalidate: () => { invalidated = true; } };
}
function sessionDirFromConfig(authDataPath, sessionId) {
    const id = String(sessionId);
    if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
        throw new Error('Session ID must be a single path segment.');
    }
    const homeDirectory = process.env.HOME || process.env.USERPROFILE || '.';
    const base = authDataPath === '~' || authDataPath.startsWith('~/') || authDataPath.startsWith('~\\')
        ? path.join(homeDirectory, authDataPath.slice(2))
        : authDataPath;
    return path.resolve(base, id);
}
