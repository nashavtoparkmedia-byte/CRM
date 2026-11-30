import { evaluateFleetVerification, extractFleetParkProof, isParkInVerifiedScope, parseExpectedParkIds, parseVerifiedParkIds, serializeVerifiedParkIds } from './session-verifier.js';

describe('Fleet provider session admission', () => {
    const valid = {
        finalUrl: 'https://fleet.yandex.ru/map/drivers?park_id=park-1',
        status: 200,
        bodyText: 'Диспетчерская Водители',
        parkProof: { parkId: 'park-1', displayName: 'Yoko', capabilityKey: 'permissions', endpointPath: '/api/parks' },
        authenticatedUiMarker: true,
        providerEndpointPath: '/api/parks',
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
        ['wrong park proof', { ...valid, parkProof: { parkId: 'park-2', displayName: 'Other', capabilityKey: 'drivers', endpointPath: '/api/parks' } }],
        ['missing authenticated UI marker', { ...valid, authenticatedUiMarker: false }],
        ['unbound provider endpoint', { ...valid, providerEndpointPath: '/api/unrelated' }],
        ['unbound proof endpoint', { ...valid, parkProof: { ...valid.parkProof, endpointPath: '/api/v1/parks' } }],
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
        expect(extractFleetParkProof({ park_id: 'park-2', name: 'Other', permissions: ['drivers'] }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', permissions: {} }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', permissions: ['denied'] }, 'park-1')).toBeNull();
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', permissions: ['drivers'] }, 'park-1', '/api/parks'))
            .toEqual({ parkId: 'park-1', displayName: 'Yoko', capabilityKey: 'permissions', endpointPath: '/api/parks' });
        expect(extractFleetParkProof({ park_id: 'park-1', name: 'Yoko', permissions: ['drivers'] }, 'park-1', '/api/other')).toBeNull();
    });

    test('round-trips the exact verified park scope', () => {
        const encoded = serializeVerifiedParkIds(['park-2', 'park-1', 'park-1']);
        expect(encoded).toBe('["park-1","park-2"]');
        expect(parseVerifiedParkIds(encoded)).toEqual(['park-1', 'park-2']);
        expect(parseVerifiedParkIds('["park-1",3]')).toEqual([]);
    });

    test('fails closed for missing, malformed, and wrong-park scopes', () => {
        expect(isParkInVerifiedScope(null, 'park-1')).toBe(false);
        expect(isParkInVerifiedScope('{"park-1":true}', 'park-1')).toBe(false);
        expect(isParkInVerifiedScope('["park-2"]', 'park-1')).toBe(false);
        expect(isParkInVerifiedScope('["park-1"]', 'park-1')).toBe(true);
    });
});
