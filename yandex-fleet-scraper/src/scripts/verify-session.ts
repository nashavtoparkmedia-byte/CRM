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
    parseExpectedParkIds,
    serializeVerifiedParkIds,
    type FleetParkProof,
} from '../lib/session-verifier.js';

chromium.use(stealthPlugin());

/**
 * Read-only Fleet provider admission for an enrolled Account.
 *
 * This is the only command allowed to set storageStateVerifiedAt and ACTIVE.
 * It visits the read-only drivers view for every configured park, rejects
 * login redirects/no-park responses, and activates only after every park has
 * passed. It never submits a provider mutation.
 */
const prisma = new PrismaClient();

export async function verifyFleetSession(accountId: string, parkIds = parseExpectedParkIds(process.env.YFS_EXPECTED_PARK_IDS), expectedEnrollmentRevision?: FleetEnrollmentRevision): Promise<void> {
    if (parkIds.length !== 6) {
        throw new Error('YFS_EXPECTED_PARK_IDS must contain exactly six unique park identifiers.');
    }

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
        for (const parkId of parkIds) {
            const page = await context.newPage();
            const proofPromises: Array<Promise<FleetParkProof | null>> = [];
            page.on('response', response => {
                const responseUrl = new URL(response.url());
                if (responseUrl.origin !== 'https://fleet.yandex.ru') return;
                if (!/^\/api\/(?:v1\/)?parks(?:\/(?:access|scope|list))?$/u.test(responseUrl.pathname)) return;
                if (response.status() < 200 || response.status() >= 300) return;
                if (!response.headers()['content-type']?.toLowerCase().includes('application/json')) return;
                proofPromises.push((async () => {
                    try {
                        return extractFleetParkProof(await response.json(), parkId, responseUrl.pathname);
                    } catch {
                        return null;
                    }
                })());
            });
            const response = await page.goto(
                `https://fleet.yandex.ru/map/drivers?park_id=${encodeURIComponent(parkId)}`,
                { waitUntil: 'domcontentloaded', timeout: 30000 },
            );
            await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => undefined);
            const parkProof = (await Promise.all(proofPromises)).find(Boolean) || null;
            const bodyText = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
            const result = evaluateFleetVerification({
                finalUrl: page.url(),
                status: response?.status() ?? null,
                bodyText,
                parkProof,
                providerEndpointPath: parkProof?.endpointPath ?? null,
                authenticatedUiMarker: /водител|drivers|contractors|диспетчерская/i.test(bodyText),
            }, parkId);
            await page.close().catch(() => undefined);
            if (!result.ok) throw new Error(`Fleet provider verification failed for configured park (${result.reason})`);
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
            console.error(error instanceof Error ? error.message : 'Fleet provider verification failed.');
            process.exitCode = 1;
        })
        .finally(() => prisma.$disconnect());
}
