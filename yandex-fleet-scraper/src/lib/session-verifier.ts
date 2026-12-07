export type FleetParkProof = {
    parkId: string;
    displayName: string;
    capabilityKey: string;
    endpointPath: string;
};

export type FleetVerificationObservation = {
    finalUrl: string;
    status: number | null;
    bodyText: string;
    /** Structured provider JSON evidence for one park, never URL/HTML reflection. */
    parkProof: FleetParkProof | null;
    /** Positive authenticated Fleet UI signal, not merely a non-error page. */
    authenticatedUiMarker: boolean;
    /** Exact provider endpoint that supplied the structured proof. */
    providerEndpointPath: string | null;
};

export type FleetVerificationResult =
    | { ok: true }
    | { ok: false; reason: string };

/** Only the JSON media type is accepted; lookalikes such as application/jsonp
 * must fail closed even when a provider appends a charset parameter. */
export function isJsonProviderContentType(contentType: string | undefined): boolean {
    const mediaType = (contentType ?? '').split(';', 1)[0]?.trim().toLowerCase();
    return mediaType === 'application/json';
}

/** Keep CLI diagnostics bounded to verifier-owned, non-sensitive reasons. */
export function toFleetVerificationDiagnostic(error: unknown): string {
    const rawMessage = error instanceof Error ? error.message : '';
    const message = rawMessage
        .replace(/^Fleet provider verification failed for configured park \([^)]*\): /u, '')
        .replace(/^Fleet provider verification failed: /u, '');
    if (/^Fleet session redirected to Yandex login\.$/u.test(message)) return message;
    if (/^Fleet session has no authenticated park access\.$/u.test(message)) return message;
    if (/^Fleet page has no positive authenticated UI marker\.$/u.test(message)) return message;
    if (/^Fleet provider did not return a valid park membership proof\.$/u.test(message)) return message;
    if (/^Fleet verification returned a non-success HTTP status\.$/u.test(message)) return message;
    if (/^Fleet verification returned a non-JSON provider response\.$/u.test(message)) return message;
    if (/^Fleet verification returned an invalid URL\.$/u.test(message)) return message;
    if (/^Fleet verification did not remain on fleet\.yandex\.ru\.$/u.test(message)) return message;
    if (/^Fleet verification did not receive proof from the allowlisted park-access endpoint\.$/u.test(message)) return message;
    if (/^Fleet park proof is not bound to the observed provider endpoint\.$/u.test(message)) return message;
    if (/^Fleet page did not positively prove access to expected park /u.test(message)) return 'Fleet provider did not prove access to a configured park.';
    return 'Yandex session verification failed.';
}

/**
 * Evaluate only the provider-visible, read-only signals required before an
 * Account may become ACTIVE. This function is deliberately side-effect free so
 * the negative cases can run without a Yandex request.
 */
export function evaluateFleetVerification(
    observation: FleetVerificationObservation,
    expectedParkId: string,
): FleetVerificationResult {
    if (observation.status === null || observation.status < 200 || observation.status >= 300) {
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

    // The current Fleet SPA renders only a short shell on this route. A
    // structured provider park proof is authoritative even when that shell
    // does not contain a stable human-readable "drivers" marker.
    if (!observation.parkProof && observation.providerEndpointPath === FLEET_PARKS_ENDPOINT_PATH) {
        return { ok: false, reason: 'Fleet provider did not return a valid park membership proof.' };
    }

    if (!observation.authenticatedUiMarker && !observation.parkProof) {
        return { ok: false, reason: 'Fleet page has no positive authenticated UI marker.' };
    }

    if (observation.parkProof?.parkId !== expectedParkId) {
        return { ok: false, reason: `Fleet page did not positively prove access to expected park ${expectedParkId}.` };
    }

    if (!observation.providerEndpointPath || !isAllowedFleetParkEndpoint(observation.providerEndpointPath)) {
        return { ok: false, reason: 'Fleet verification did not receive proof from the allowlisted park-access endpoint.' };
    }

    if (observation.parkProof.endpointPath !== observation.providerEndpointPath) {
        return { ok: false, reason: 'Fleet park proof is not bound to the observed provider endpoint.' };
    }

    return { ok: true };
}

const CAPABILITY_KEYS = ['capabilities', 'permissions', 'roles'];
const DISPLAY_KEYS = ['name', 'title', 'park_name', 'parkName'];
const PARK_ENDPOINT_PATH = /^\/api\/(?:v1\/)?parks(?:\/(?:access|scope|list))?$/u;
const FLEET_PARKS_ENDPOINT_PATH = '/api/fleet/ui/v1/user/parks';
const AFFIRMATIVE_CAPABILITY = /^(?:read[_:-]?)?(?:drivers?|contractors?|fleet|park)(?:[_:-]?(?:read|view|list|access))?$/iu;

export function isAllowedFleetParkEndpoint(pathname: string): boolean {
    return PARK_ENDPOINT_PATH.test(pathname) || pathname === FLEET_PARKS_ENDPOINT_PATH;
}

function hasAffirmativeCapability(candidate: unknown): boolean {
    if (candidate === true) return true;
    if (typeof candidate === 'string') return AFFIRMATIVE_CAPABILITY.test(candidate.trim()) && !/denied|none|false|forbidden/i.test(candidate);
    if (Array.isArray(candidate)) return candidate.some(item => typeof item === 'string' && hasAffirmativeCapability(item));
    if (!candidate || typeof candidate !== 'object') return false;
    return Object.entries(candidate as Record<string, unknown>).some(([key, value]) => (
        AFFIRMATIVE_CAPABILITY.test(key) && hasAffirmativeCapability(value)
    ));
}

function proofCandidates(payload: unknown): unknown[] {
    if (!payload || typeof payload !== 'object') return [];
    const root = payload as Record<string, unknown>;
    const candidates: unknown[] = [];
    for (const key of ['park', 'parks']) {
        const value = root[key];
        if (Array.isArray(value)) candidates.push(...value);
        else if (value && typeof value === 'object') candidates.push(value);
    }
    if (root.data && typeof root.data === 'object') {
        const data = root.data as Record<string, unknown>;
        for (const key of ['park', 'parks']) {
            const value = data[key];
            if (Array.isArray(value)) candidates.push(...value);
            else if (value && typeof value === 'object') candidates.push(value);
        }
    }
    if (root.park_id !== undefined || root.parkId !== undefined) candidates.push(root);
    return candidates;
}

/**
 * Extract positive park access evidence from a provider JSON response.
 * A bare echoed id, URL, query parameter, or HTML attribute is intentionally
 * insufficient: the same object must carry a display name and a capability
 * field supplied by the provider.
 */
export function extractFleetParkProof(payload: unknown, expectedParkId: string, endpointPath = '/api/parks'): FleetParkProof | null {
    if (!isAllowedFleetParkEndpoint(endpointPath)) return null;

    // Fleet's current read-only parks contract is the authoritative provider
    // membership list. A query-string or HTML reflection is never sufficient.
    // Require exactly one well-formed record with provider metadata so a bare
    // echoed id cannot manufacture admission.
    if (endpointPath === FLEET_PARKS_ENDPOINT_PATH) {
        if (!payload || typeof payload !== 'object') return null;
        const root = payload as Record<string, unknown>;
        const memberships = Array.isArray(root.parks) ? root.parks : [];
        const matches = memberships.filter(candidate => candidate && typeof candidate === 'object'
            && (candidate as Record<string, unknown>).id === expectedParkId) as Record<string, unknown>[];
        if (matches.length !== 1) return null;
        const membership = matches[0];
        const displayName = typeof membership.name === 'string' && membership.name.trim().length >= 2 ? membership.name.trim() : null;
        const brand = typeof membership.brand === 'string' && membership.brand.trim().length >= 1;
        const specifications = Array.isArray(membership.specifications)
            && membership.specifications.length > 0
            && membership.specifications.every(value => typeof value === 'string' && value.trim().length > 0);

        if (displayName && brand && specifications) {
            return { parkId: expectedParkId, displayName, capabilityKey: 'parks.membership', endpointPath };
        }
        return null;
    }

    for (const value of proofCandidates(payload)) {
        if (!value || typeof value !== 'object') continue;
        const record = value as Record<string, unknown>;
        const parkId = typeof record.park_id === 'string'
            ? record.park_id
            : typeof record.parkId === 'string'
                ? record.parkId
                : null;
        const displayName = DISPLAY_KEYS
            .map(key => record[key])
            .find(candidate => typeof candidate === 'string' && candidate.trim().length >= 2) as string | undefined;
        const capabilityKey = CAPABILITY_KEYS.find(key => hasAffirmativeCapability(record[key]));

        if (parkId === expectedParkId && displayName && capabilityKey) {
            return { parkId, displayName: displayName.trim(), capabilityKey, endpointPath };
        }
    }
    return null;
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

export function validateExpectedParkScope(parkIds: string[]): void {
    if (parkIds.length !== 6 || new Set(parkIds).size !== 6 || parkIds.some(id => !/^[A-Za-z0-9_-]{3,128}$/.test(id))) {
        throw new Error('YFS_EXPECTED_PARK_IDS must contain exactly six unique valid park identifiers.');
    }
}

export function serializeVerifiedParkIds(ids: string[]): string {
    return JSON.stringify([...new Set(ids)].sort());
}

export function parseVerifiedParkIds(raw: string | null | undefined): string[] {
    if (!raw) return [];
    try {
        const value = JSON.parse(raw);
        if (!Array.isArray(value) || value.length === 0 || value.some(id => typeof id !== 'string')) return [];
        return [...new Set(value)].sort();
    } catch {
        return [];
    }
}

export function isParkInVerifiedScope(raw: string | null | undefined, parkId: string): boolean {
    return parseVerifiedParkIds(raw).includes(parkId);
}
