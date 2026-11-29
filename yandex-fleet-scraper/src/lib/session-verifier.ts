export type FleetParkProof = {
    parkId: string;
    displayName: string;
    capabilityKey: string;
};

export type FleetVerificationObservation = {
    finalUrl: string;
    status: number | null;
    bodyText: string;
    /** Structured provider JSON evidence for one park, never URL/HTML reflection. */
    parkProof: FleetParkProof | null;
    /** Positive authenticated Fleet UI signal, not merely a non-error page. */
    authenticatedUiMarker: boolean;
};

export type FleetVerificationResult =
    | { ok: true }
    | { ok: false; reason: string };

/**
 * Evaluate only the provider-visible, read-only signals required before an
 * Account may become ACTIVE. This function is deliberately side-effect free so
 * the negative cases can run without a Yandex request.
 */
export function evaluateFleetVerification(
    observation: FleetVerificationObservation,
    expectedParkId: string,
): FleetVerificationResult {
    if (observation.status === null || observation.status < 200 || observation.status >= 400) {
        return { ok: false, reason: 'Fleet verification returned a non-success HTTP status.' };
    }

    let url: URL;
    try {
        url = new URL(observation.finalUrl);
    } catch {
        return { ok: false, reason: 'Fleet verification returned an invalid URL.' };
    }

    if (url.protocol !== 'https:' || url.hostname !== 'fleet.yandex.ru') {
        return { ok: false, reason: 'Fleet verification did not remain on fleet.yandex.ru.' };
    }

    if (/passport\.yandex\.ru|\/login(?:[/?]|$)/i.test(url.href)) {
        return { ok: false, reason: 'Fleet session redirected to Yandex login.' };
    }

    if (/парки не найдены|войдите в аккаунт|sign in|log in/i.test(observation.bodyText)) {
        return { ok: false, reason: 'Fleet session has no authenticated park access.' };
    }

    if (!observation.authenticatedUiMarker) {
        return { ok: false, reason: 'Fleet page has no positive authenticated UI marker.' };
    }

    if (observation.parkProof?.parkId !== expectedParkId) {
        return { ok: false, reason: `Fleet page did not positively prove access to expected park ${expectedParkId}.` };
    }

    return { ok: true };
}

const CAPABILITY_KEYS = ['capabilities', 'permissions', 'roles', 'drivers', 'contractors', 'entities'];
const DISPLAY_KEYS = ['name', 'title', 'park_name', 'parkName'];

/**
 * Extract positive park access evidence from a provider JSON response.
 * A bare echoed id, URL, query parameter, or HTML attribute is intentionally
 * insufficient: the same object must carry a display name and a capability
 * field supplied by the provider.
 */
export function extractFleetParkProof(payload: unknown, expectedParkId: string): FleetParkProof | null {
    const visit = (value: unknown): FleetParkProof | null => {
        if (Array.isArray(value)) {
            for (const item of value) {
                const found = visit(item);
                if (found) return found;
            }
            return null;
        }
        if (!value || typeof value !== 'object') return null;

        const record = value as Record<string, unknown>;
        const parkId = typeof record.park_id === 'string'
            ? record.park_id
            : typeof record.parkId === 'string'
                ? record.parkId
                : null;
        const displayName = DISPLAY_KEYS
            .map(key => record[key])
            .find(candidate => typeof candidate === 'string' && candidate.trim().length >= 2) as string | undefined;
        const capabilityKey = CAPABILITY_KEYS.find(key => {
            const candidate = record[key];
            return Array.isArray(candidate)
                ? candidate.length > 0
                : typeof candidate === 'string'
                    ? candidate.trim().length > 0
                    : Boolean(candidate && typeof candidate === 'object');
        });

        if (parkId === expectedParkId && displayName && capabilityKey) {
            return { parkId, displayName: displayName.trim(), capabilityKey };
        }

        for (const child of Object.values(record)) {
            const found = visit(child);
            if (found) return found;
        }
        return null;
    };

    return visit(payload);
}

export function parseExpectedParkIds(raw: string | undefined): string[] {
    const ids = (raw || '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean);

    if (ids.length === 0) throw new Error('YFS_EXPECTED_PARK_IDS is required before provider verification.');
    if (ids.some(id => !/^[A-Za-z0-9_-]{3,128}$/.test(id))) {
        throw new Error('YFS_EXPECTED_PARK_IDS contains an invalid park identifier.');
    }
    return [...new Set(ids)];
}
