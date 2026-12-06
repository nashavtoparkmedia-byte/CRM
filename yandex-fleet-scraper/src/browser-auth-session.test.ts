import { validateBrowserAuthInput } from './browser-auth-session.js';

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
});
