import { decryptFleetStorageState, encryptFleetStorageState } from './session-state.js';

const KEY = '01234567890123456789012345678901';

describe('Fleet encrypted session state', () => {
    test('round-trips a Playwright-compatible state without exposing plaintext', () => {
        const state = {
            cookies: [{ name: 'session_id', value: 'synthetic-session', domain: '.yandex.ru' }],
            origins: [{ origin: 'https://fleet.yandex.ru', localStorage: [] }],
        };

        const encoded = encryptFleetStorageState(state, KEY);

        expect(encoded).not.toContain('synthetic-session');
        expect(decryptFleetStorageState(encoded, KEY)).toEqual(state);
    });

    test('rejects a state without cookies', () => {
        expect(() => encryptFleetStorageState({ origins: [] }, KEY)).toThrow('cookies array');
    });

    test('rejects malformed cookie and origin entries', () => {
        expect(() => encryptFleetStorageState({ cookies: [{ value: 'missing-name' }] }, KEY)).toThrow('invalid cookie');
        expect(() => encryptFleetStorageState({ cookies: [], origins: [{ origin: 'https://fleet.yandex.ru', localStorage: [{ name: 'x' }] }] }, KEY)).toThrow('invalid origin');
        expect(() => encryptFleetStorageState({ cookies: [], origins: [{ origin: 'https://example.test', localStorage: [] }] }, KEY)).toThrow('invalid origin');
        expect(() => encryptFleetStorageState({ cookies: [], origins: [{ origin: 'https://fleet.yandex.ru.evil.example', localStorage: [] }] }, KEY)).toThrow('invalid origin');
    });

    test('rejects tampering and a wrong key', () => {
        const encoded = encryptFleetStorageState({ cookies: [] }, KEY);
        const tampered = `${encoded.slice(0, -1)}${encoded.endsWith('0') ? '1' : '0'}`;

        expect(() => decryptFleetStorageState(tampered, KEY)).toThrow('Invalid or unreadable');
        expect(() => decryptFleetStorageState(encoded, 'abcdefghijklmnopqrstuvwxyz123456')).toThrow('Invalid or unreadable');
    });
});
