export type FleetVerificationObservation = {
    finalUrl: string;
    status: number | null;
    bodyText: string;
    /** Explicit evidence extracted from the rendered page for one park. */
    proofParkId: string | null;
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

    if (observation.proofParkId !== expectedParkId) {
        return { ok: false, reason: `Fleet page did not positively prove access to expected park ${expectedParkId}.` };
    }

    return { ok: true };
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
