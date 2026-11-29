import { evaluateFleetVerification, extractFleetParkProof, parseExpectedParkIds } from './session-verifier.js';

describe('Fleet provider session admission', () => {
    const valid = {
        finalUrl: 'https://fleet.yandex.ru/map/drivers?park_id=park-1',
        status: 200,
        bodyText: 'Диспетчерская Водители',
        parkProof: { parkId: 'park-1', displayName: 'Yoko', capabilityKey: 'drivers' },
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
        ['empty SPA', { ...valid, bodyText: '', authenticatedUiMarker: false, parkProof: null }],
        ['missing expected park proof', { ...valid, parkProof: null }],
        ['wrong park proof', { ...valid, parkProof: { parkId: 'park-2', displayName: 'Other', capabilityKey: 'drivers' } }],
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

    test('rejects reflected-only park ids and accepts structured provider evidence', () => {
        expect(extractFleetParkProof({ park_id: 'park-1' }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ href: '/map?park_id=park-1', name: 'Yoko' }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-2', name: 'Other', drivers: [{}] }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', drivers: [] }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', drivers: [{ id: 'd1' }] }, 'park-1'))
            .toEqual({ parkId: 'park-1', displayName: 'Yoko', capabilityKey: 'drivers' });
    });
});
