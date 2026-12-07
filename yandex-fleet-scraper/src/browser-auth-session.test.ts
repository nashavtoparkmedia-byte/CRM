import { isAllowedLoginRedirect, isAllowedLoginRequest, isBlockedOperationalUrl, isLoginCeremonyUrl, shouldSuppressCompletedFailure, toPublicVerificationError, validateBrowserAuthInput, validateBrowserAuthRelayHeaders } from './browser-auth-session.js';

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

    it('allows only login/MFA traffic and blocks operational Fleet documents and APIs', () => {
        expect(isLoginCeremonyUrl('https://fleet.yandex.ru/')).toBe(true);
        expect(isLoginCeremonyUrl('https://passport.yandex.ru/auth/')).toBe(true);
        expect(isLoginCeremonyUrl('https://passport.yandex.ru/pwl-yandex/auth/add?origin=fleet-web&retpath=https%3A%2F%2Ffleet.yandex.ru%2F')).toBe(true);
        expect(isLoginCeremonyUrl('https://passport.yandex.ru/pwl-yandex/other')).toBe(false);
        expect(isLoginCeremonyUrl('https://fleet.yandex.ru/pwl-yandex/auth/add')).toBe(false);
        expect(isLoginCeremonyUrl('https://passport.yandex.ru:444/pwl-yandex/auth/add')).toBe(false);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/login')).toBe(true);
        expect(isAllowedLoginRequest('http://passport.yandex.ru/auth/')).toBe(false);
        expect(isAllowedLoginRequest('https://yastatic.net/some/login-asset.js')).toBe(true);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/parks/users/profile')).toBe(true);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/user/parks')).toBe(true);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/parks/users/profile/other')).toBe(false);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/parks')).toBe(false);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru:444/api/fleet/ui/v1/user/parks')).toBe(false);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/user/parks?park_id=unexpected')).toBe(false);
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/fleet/ui/v1/user/parks', method)).toBe(false);
        }
        expect(isBlockedOperationalUrl('https://fleet.yandex.ru/contractors/scoring')).toBe(true);
        expect(isBlockedOperationalUrl('https://fleet.yandex.ru/api/v1/parks')).toBe(true);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/contractors/scoring')).toBe(false);
        expect(isAllowedLoginRequest('https://fleet.yandex.ru/api/v1/parks')).toBe(false);
        expect(isAllowedLoginRequest('https://evil.example/')).toBe(false);
        expect(isAllowedLoginRedirect('https://fleet.yandex.ru/login', 'https://fleet.yandex.ru/auth/step', 302)).toBe(true);
        expect(isAllowedLoginRedirect('https://fleet.yandex.ru/login', 'https://fleet.yandex.ru/map/drivers?park_id=secret', 302)).toBe(false);
        expect(isAllowedLoginRedirect('https://fleet.yandex.ru/login', 'https://fleet.yandex.ru/api/v1/parks', 302)).toBe(false);
    });

    it('exposes only bounded verification diagnostics', () => {
        expect(toPublicVerificationError(new Error('Fleet page did not positively prove access to expected park secret-park-id.')))
            .toBe('Fleet provider did not prove access to a configured park.');
        expect(toPublicVerificationError(new Error('Fleet provider verification failed for configured park (park-1): Fleet page did not positively prove access to expected park park-1.')))
            .toBe('Fleet provider did not prove access to a configured park.');
        expect(toPublicVerificationError(new Error('Fleet provider verification failed: Fleet verification returned a non-JSON provider response.')))
            .toBe('Fleet verification returned a non-JSON provider response.');
        expect(toPublicVerificationError(new Error('Fleet page has no positive authenticated UI marker.')))
            .toBe('Fleet page has no positive authenticated UI marker.');
        expect(toPublicVerificationError(new Error('Fleet provider did not return a valid park membership proof.')))
            .toBe('Fleet provider did not return a valid park membership proof.');
        expect(toPublicVerificationError(new Error('provider returned cookies=secret')))
            .toBe('Yandex session verification failed.');
    });

    it('only hides a relay failure when canonical verification is newer', () => {
        const verifiedAt = new Date('2026-12-07T10:00:00.000Z');
        expect(shouldSuppressCompletedFailure('FAILED', '2026-12-07T09:59:00.000Z', 'ACTIVE', verifiedAt)).toBe(true);
        expect(shouldSuppressCompletedFailure('FAILED', '2026-12-07T10:01:00.000Z', 'ACTIVE', verifiedAt)).toBe(false);
        expect(shouldSuppressCompletedFailure('FAILED', '2026-12-07T09:59:00.000Z', 'NEED_REAUTH', verifiedAt)).toBe(false);
        expect(shouldSuppressCompletedFailure('FAILED', 'not-a-date', 'ACTIVE', verifiedAt)).toBe(false);
    });
});
