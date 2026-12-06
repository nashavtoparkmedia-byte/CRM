import { validateBrowserAuthInput, validateBrowserAuthRelayHeaders } from './browser-auth-session.js';

describe('browser-only Yandex auth relay input contract', () => {
    it('accepts bounded click and keyboard events', () => {
        expect(validateBrowserAuthInput({ kind: 'click', x: 12, y: 34 })).toEqual({ kind: 'click', x: 12, y: 34 });
        expect(validateBrowserAuthInput({ kind: 'key', key: 'Enter' })).toEqual({ kind: 'key', key: 'Enter' });
        expect(validateBrowserAuthInput({ kind: 'text', text: 'Owner input' })).toEqual({ kind: 'text', text: 'Owner input' });
    });

    it('rejects malformed, negative, and oversized input without touching a browser', () => {
        expect(() => validateBrowserAuthInput({ kind: 'click', x: -1, y: 2 })).toThrow('Unsupported browser input');
        expect(() => validateBrowserAuthInput({ kind: 'key', key: '' })).toThrow('Unsupported browser input');
        expect(() => validateBrowserAuthInput({ kind: 'text', text: 'x'.repeat(513) })).toThrow('Unsupported browser input');
        expect(() => validateBrowserAuthInput({ kind: 'password', value: 'secret' })).toThrow('Unsupported browser input');
    });

    it('rejects direct relay calls and binds accepted calls to an operator', () => {
        const valid = {
            'x-yfs-browser-auth-relay': 'relay-secret',
            'x-yfs-browser-auth-operator': 'staff-123',
            'x-yfs-browser-auth-session': 'relay-session-1234',
        };
        expect(validateBrowserAuthRelayHeaders(valid, 'relay-secret')).toEqual({ operatorId: 'staff-123', relayId: 'relay-session-1234' });
        expect(validateBrowserAuthRelayHeaders({}, 'relay-secret')).toBeNull();
        expect(validateBrowserAuthRelayHeaders({ ...valid, 'x-yfs-browser-auth-relay': 'wrong' }, 'relay-secret')).toBeNull();
        expect(validateBrowserAuthRelayHeaders({ ...valid, 'x-yfs-browser-auth-operator': 'staff id' }, 'relay-secret')).toBeNull();
        expect(validateBrowserAuthRelayHeaders(valid, undefined)).toBeNull();
    });
});
