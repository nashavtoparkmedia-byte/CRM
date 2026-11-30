import { decrypt, encrypt } from './encryption.js';

/** The subset of Playwright storageState we persist; runtime validates it. */
export type FleetStorageState = {
    cookies: unknown[];
    origins?: unknown[];
};

function validateStorageState(value: unknown): FleetStorageState {
    if (!value || typeof value !== 'object') {
        throw new Error('Invalid Fleet storage state.');
    }

    const state = value as { cookies?: unknown; origins?: unknown };
    if (!Array.isArray(state.cookies)) {
        throw new Error('Fleet storage state must contain a cookies array.');
    }
    for (const cookie of state.cookies) {
        if (!cookie || typeof cookie !== 'object') throw new Error('Fleet storage state contains an invalid cookie.');
        const item = cookie as Record<string, unknown>;
        if (typeof item.name !== 'string' || item.name.length === 0 || typeof item.value !== 'string') {
            throw new Error('Fleet storage state contains an invalid cookie.');
        }
        for (const key of ['domain', 'path', 'sameSite']) {
            if (item[key] !== undefined && typeof item[key] !== 'string') throw new Error('Fleet storage state contains an invalid cookie.');
        }
    }
    if (state.origins !== undefined && !Array.isArray(state.origins)) {
        throw new Error('Fleet storage state origins must be an array.');
    }
    for (const origin of state.origins ?? []) {
        if (!origin || typeof origin !== 'object') throw new Error('Fleet storage state contains an invalid origin.');
        const item = origin as Record<string, unknown>;
        if (typeof item.origin !== 'string') {
            throw new Error('Fleet storage state contains an invalid origin.');
        }
        try {
            if (new URL(item.origin).origin !== 'https://fleet.yandex.ru') {
                throw new Error('Fleet storage state contains an invalid origin.');
            }
        } catch {
            throw new Error('Fleet storage state contains an invalid origin.');
        }
        if (!Array.isArray(item.localStorage) || item.localStorage.some(entry => (
            !entry || typeof entry !== 'object'
            || typeof (entry as Record<string, unknown>).name !== 'string'
            || typeof (entry as Record<string, unknown>).value !== 'string'
        ))) throw new Error('Fleet storage state contains an invalid origin.');
    }

    return value as FleetStorageState;
}

/** Encrypt a Playwright-compatible state before it enters the YFS Account row. */
export function encryptFleetStorageState(state: unknown, key?: string): string {
    return encrypt(JSON.stringify(validateStorageState(state)), key);
}

/** Decrypt and validate the state used to seed a worker browser context. */
export function decryptFleetStorageState(encoded: string, key?: string): FleetStorageState {
    let parsed: unknown;
    try {
        parsed = JSON.parse(decrypt(encoded, key));
    } catch {
        throw new Error('Invalid or unreadable Fleet storage state.');
    }
    return validateStorageState(parsed);
}
