import { evaluateFleetVerification, parseExpectedParkIds } from './session-verifier.js';

describe('Fleet provider session admission', () => {
    const valid = {
        finalUrl: 'https://fleet.yandex.ru/map/drivers?park_id=park-1',
        status: 200,
        bodyText: 'Диспетчерская Водители',
        proofParkId: 'park-1',
        authenticatedUiMarker: true,
    };

    test('accepts an authenticated Fleet park page', () => {
        expect(evaluateFleetVerification(valid, 'park-1')).toEqual({ ok: true });
    });

    test.each([
        ['login redirect', { ...valid, finalUrl: 'https://passport.yandex.ru/auth' }],
        ['no park access', { ...valid, bodyText: 'Парки не найдены' }],
        ['wrong host', { ...valid, finalUrl: 'https://example.test/' }],
        ['provider failure', { ...valid, status: 503 }],
        ['empty SPA', { ...valid, bodyText: '', authenticatedUiMarker: false, proofParkId: null }],
        ['missing expected park proof', { ...valid, proofParkId: null }],
        ['wrong park proof', { ...valid, proofParkId: 'park-2' }],
        ['missing authenticated UI marker', { ...valid, authenticatedUiMarker: false }],
    ])('rejects %s', (_name, observation) => {
        expect(evaluateFleetVerification(observation, 'park-1')).toMatchObject({ ok: false });
    });

    test('requires and de-duplicates an explicit park scope', () => {
        expect(parseExpectedParkIds('park-1,park-2,park-1')).toEqual(['park-1', 'park-2']);
        expect(() => parseExpectedParkIds(undefined)).toThrow('YFS_EXPECTED_PARK_IDS');
        expect(() => parseExpectedParkIds('park-1,')).not.toThrow();
        expect(() => parseExpectedParkIds('park-1,not valid')).toThrow('invalid park');
    });
});
