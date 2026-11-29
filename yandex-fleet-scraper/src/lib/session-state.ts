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
    if (state.origins !== undefined && !Array.isArray(state.origins)) {
        throw new Error('Fleet storage state origins must be an array.');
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
