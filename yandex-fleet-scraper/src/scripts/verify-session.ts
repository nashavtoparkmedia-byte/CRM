import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { chromium } from 'playwright-extra';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import { decryptFleetStorageState } from '../lib/session-state.js';
import { createHash } from 'node:crypto';
import type { FleetEnrollmentRevision } from './enroll-session.js';
import {
    evaluateFleetVerification,
    extractFleetParkProof,
    isJsonProviderContentType,
    parseExpectedParkIds,
    serializeVerifiedParkIds,
    toFleetVerificationDiagnostic,
    validateExpectedParkScope,
} from '../lib/session-verifier.js';

chromium.use(stealthPlugin());

/**
 * Read-only Fleet provider admission for an enrolled Account.
 *
 * This is the only command allowed to set storageStateVerifiedAt and ACTIVE.
 * It performs one exact provider-owned read of the authorized park list,
 * rejects login redirects/malformed or incomplete membership responses, and
 * activates only after every configured park has passed. It never navigates
 * the operational SPA or submits a provider mutation.
 */
const prisma = new PrismaClient();

export async function verifyFleetSession(accountId: string, parkIds = parseExpectedParkIds(process.env.YFS_EXPECTED_PARK_IDS), expectedEnrollmentRevision?: FleetEnrollmentRevision): Promise<void> {
    validateExpectedParkScope(parkIds);

    const account = await prisma.account.findUnique({
        where: { id: accountId },
        select: { id: true, storageStateEncrypted: true, storageStateUpdatedAt: true },
    });
    if (!account?.storageStateEncrypted || !account.storageStateUpdatedAt) {
        throw new Error('No enrolled Fleet session found; run npm run enroll:session first.');
    }
    const enrollmentRevision = account.storageStateUpdatedAt;
    const storageStateHash = createHash('sha256').update(account.storageStateEncrypted).digest('hex');
    if (expectedEnrollmentRevision && (enrollmentRevision.getTime() !== expectedEnrollmentRevision.updatedAt.getTime()
        || storageStateHash !== expectedEnrollmentRevision.storageStateHash)) {
        throw new Error('Fleet session changed before verification; retry authorization.');
    }

    const storageState = decryptFleetStorageState(account.storageStateEncrypted);
    const browser = await chromium.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
    let context: import('playwright').BrowserContext | undefined;
    try {
        context = await browser.newContext({ storageState: storageState as any });
        const providerEndpointPath = '/api/fleet/ui/v1/user/parks';
        const page = await context.newPage();
        const response = await page.request.get(`https://fleet.yandex.ru${providerEndpointPath}`, { maxRedirects: 0, timeout: 30000 });
        const finalUrl = response.url();
        let observedProviderPath: string | null = null;
        try {
            const final = new URL(finalUrl);
            if (final.origin === 'https://fleet.yandex.ru' && final.pathname === providerEndpointPath && final.search === '') {
                observedProviderPath = providerEndpointPath;
            }
        } catch { /* evaluator reports an invalid final URL */ }
        const contentType = response.headers()['content-type'];
        if (!isJsonProviderContentType(contentType)) throw new Error('Fleet verification returned a non-JSON provider response.');
        const body = await response.text();
        let payload: unknown = null;
        try { payload = JSON.parse(body); } catch { /* evaluator reports malformed provider data */ }
        await page.close().catch(() => undefined);

        for (const parkId of parkIds) {
            const parkProof = extractFleetParkProof(payload, parkId, providerEndpointPath);
            const result = evaluateFleetVerification({
                finalUrl,
                status: response.status(),
                bodyText: '',
                parkProof,
                providerEndpointPath: observedProviderPath,
                authenticatedUiMarker: false,
            }, parkId);
            if (!result.ok) throw new Error(`Fleet provider verification failed: ${result.reason}`);
        }

        const activated = await prisma.account.updateMany({
            where: { id: account.id, storageStateUpdatedAt: enrollmentRevision, storageStateEncrypted: account.storageStateEncrypted },
            data: {
                storageStateVerifiedAt: new Date(),
                verifiedParkIds: serializeVerifiedParkIds(parkIds),
                state: 'ACTIVE',
                failureStreak: 0,
                healthScore: 100,
            },
        });
        if (activated.count !== 1) throw new Error('Fleet session changed during verification; retry authorization.');
        console.log(`Fleet provider session verified for ${parkIds.length} configured park(s); account activated.`);
    } catch (error) {
        await prisma.account.updateMany({
            where: { id: account.id, storageStateUpdatedAt: enrollmentRevision, storageStateEncrypted: account.storageStateEncrypted },
            data: { state: 'NEED_REAUTH', storageStateVerifiedAt: null, verifiedParkIds: null },
        }).catch(() => undefined);
        throw error;
    } finally {
        await context?.close().catch(() => undefined);
        await browser.close().catch(() => undefined);
    }
}

async function main(): Promise<void> {
    const accountId = process.env.YFS_ACCOUNT_ID?.trim();
    if (!accountId) throw new Error('YFS_ACCOUNT_ID is required.');
    await verifyFleetSession(accountId);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
        .catch((error: unknown) => {
            // Keep provider response details and configured park identifiers out
            // of CLI logs; the authenticated CRM relay exposes only bounded
            // diagnostics through toPublicVerificationError().
            console.error(toFleetVerificationDiagnostic(error));
            process.exitCode = 1;
        })
        .finally(() => prisma.$disconnect());
}
