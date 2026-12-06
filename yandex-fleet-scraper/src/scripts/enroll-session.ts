import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { chromium } from 'playwright-extra';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import { encryptFleetStorageState } from '../lib/session-state.js';
import { createHash } from 'node:crypto';

chromium.use(stealthPlugin());

/**
 * Bind the Owner-approved persistent Fleet login to one YFS Account.
 *
 * The browser profile is created by `npm run login`; this command captures its
 * Playwright state and encrypts it with STORAGESTATE_ENC_KEY. Enrollment alone
 * never marks the Account ACTIVE: a separate read-only provider verification
 * must prove the configured park scope first. No password or session material
 * is printed.
 */
const prisma = new PrismaClient();

export type FleetEnrollmentRevision = { updatedAt: Date; storageStateHash: string };

export async function enrollFleetSession(accountId: string, profileDir = process.env.YFS_PROFILE_DIR?.trim() || path.join(process.cwd(), '.bot_profile')): Promise<FleetEnrollmentRevision> {
    const account = await prisma.account.findUnique({ where: { id: accountId }, select: { id: true } });
    if (!account) throw new Error('YFS account was not found.');

    const context = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    });

    try {
        const state = await context.storageState();
        if (state.cookies.length === 0 && state.origins.every(origin => origin.localStorage.length === 0)) {
            throw new Error('No persisted Fleet session found; complete npm run login before enrollment.');
        }
        const encrypted = encryptFleetStorageState(state);
        const storageStateHash = createHash('sha256').update(encrypted).digest('hex');
        const enrolledAt = new Date();
        await prisma.account.update({
            where: { id: account.id },
            data: {
                storageStateEncrypted: encrypted,
                storageStateUpdatedAt: enrolledAt,
                storageStateVerifiedAt: null,
                verifiedParkIds: null,
                state: 'NEED_REAUTH',
                failureStreak: 0,
                healthScore: 100,
            },
        });
        console.log('Fleet session enrolled; provider verification is required before activation.');
        return { updatedAt: enrolledAt, storageStateHash };
    } finally {
        await context.close().catch(() => undefined);
    }
}

async function main(): Promise<void> {
    const accountId = process.env.YFS_ACCOUNT_ID?.trim();
    if (!accountId) throw new Error('YFS_ACCOUNT_ID is required.');
    await enrollFleetSession(accountId);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main()
        .catch((error: unknown) => {
            console.error(error instanceof Error ? error.message : 'Fleet session enrollment failed.');
            process.exitCode = 1;
        })
        .finally(() => prisma.$disconnect());
}
