import path from 'node:path';
import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import { PrismaClient } from '@prisma/client';
import { enrollFleetSession } from './scripts/enroll-session.js';
import { verifyFleetSession } from './scripts/verify-session.js';

chromium.use(stealthPlugin());

export type BrowserAuthInput =
    | { kind: 'click'; x: number; y: number }
    | { kind: 'key'; key: string }
    | { kind: 'text'; text: string };

export type BrowserAuthStatus =
    | 'IDLE'
    | 'RUNNING'
    | 'VERIFYING'
    | 'ACTIVE'
    | 'NEED_REAUTH'
    | 'CAPTCHA'
    | 'FAILED'
    | 'CANCELLED';

type SessionRecord = {
    accountId: string;
    profileDir: string;
    context: BrowserContext;
    page: Page;
    state: BrowserAuthStatus;
    startedAt: string;
    error: string | null;
    finishPromise: Promise<void> | null;
};

const MAX_INPUT_TEXT = 512;
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

export function validateBrowserAuthInput(input: unknown): BrowserAuthInput {
    if (!input || typeof input !== 'object') throw new Error('Unsupported browser input.');
    const value = input as Record<string, unknown>;
    if (value.kind === 'click'
        && Number.isFinite(Number(value.x)) && Number.isFinite(Number(value.y))
        && Number(value.x) >= 0 && Number(value.y) >= 0) {
        return { kind: 'click', x: Number(value.x), y: Number(value.y) };
    }
    if (value.kind === 'key' && typeof value.key === 'string' && value.key.length > 0 && value.key.length <= 64) {
        return { kind: 'key', key: value.key };
    }
    if (value.kind === 'text' && typeof value.text === 'string' && value.text.length <= MAX_INPUT_TEXT) {
        return { kind: 'text', text: value.text };
    }
    throw new Error('Unsupported browser input.');
}

/**
 * One on-demand browser relay for the existing YFS persistent profile.
 * The CRM only receives screenshots and forwards input events; credentials are
 * entered into the provider page and are never stored or logged by this class.
 */
export class BrowserAuthSessionManager {
    private readonly sessions = new Map<string, SessionRecord>();

    constructor(private readonly prisma: PrismaClient) {}

    async start(accountId: string): Promise<{ started: boolean; status: BrowserAuthStatus }> {
        const existing = this.sessions.get(accountId);
        if (existing) return { started: false, status: existing.state };

        const account = await this.prisma.account.findUnique({ where: { id: accountId }, select: { id: true } });
        if (!account) throw new Error('YFS account was not found.');

        const profileDir = process.env.YFS_PROFILE_DIR?.trim() || path.join(process.cwd(), '.bot_profile');
        const context = await chromium.launchPersistentContext(profileDir, {
            headless: true,
            args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
            locale: 'ru-RU',
            viewport: { width: 1280, height: 800 },
            ignoreDefaultArgs: ['--enable-automation'],
        });
        await context.addInitScript("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})");
        const page = context.pages()[0] ?? await context.newPage();
        const session: SessionRecord = {
            accountId,
            profileDir,
            context,
            page,
            state: 'RUNNING',
            startedAt: new Date().toISOString(),
            error: null,
            finishPromise: null,
        };
        this.sessions.set(accountId, session);
        try {
            await page.goto('https://fleet.yandex.ru/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
        } catch {
            // The provider page remains available for manual retry in the relay.
        }
        const timeout = setTimeout(() => {
            void this.cancel(accountId, 'login session expired');
        }, LOGIN_TIMEOUT_MS);
        timeout.unref?.();
        return { started: true, status: session.state };
    }

    async screenshot(accountId: string): Promise<Buffer | null> {
        const session = this.sessions.get(accountId);
        if (!session || session.state !== 'RUNNING') return null;
        return session.page.screenshot({ type: 'jpeg', quality: 72 });
    }

    async input(accountId: string, input: BrowserAuthInput): Promise<void> {
        const session = this.sessions.get(accountId);
        if (!session || session.state !== 'RUNNING') throw new Error('No active Yandex login session.');
        if (input.kind === 'click') {
            if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0) {
                throw new Error('Invalid browser coordinates.');
            }
            await session.page.mouse.click(input.x, input.y);
            return;
        }
        if (input.kind === 'key') {
            if (!input.key || input.key.length > 64) throw new Error('Invalid browser key.');
            await session.page.keyboard.press(input.key);
            return;
        }
        if (input.text.length > MAX_INPUT_TEXT) throw new Error('Browser text input is too long.');
        await session.page.keyboard.insertText(input.text);
    }

    async finish(accountId: string): Promise<void> {
        const session = this.sessions.get(accountId);
        if (!session) throw new Error('No active Yandex login session.');
        if (session.finishPromise) return session.finishPromise;
        session.finishPromise = (async () => {
            session.state = 'VERIFYING';
            await session.context.close().catch(() => undefined);
            try {
                await enrollFleetSession(accountId, session.profileDir);
                await verifyFleetSession(accountId);
                session.state = 'ACTIVE';
            } catch (error: unknown) {
                session.error = error instanceof Error ? error.message : 'Fleet verification failed.';
                session.state = 'FAILED';
                throw error;
            } finally {
                this.sessions.delete(accountId);
            }
        })();
        return session.finishPromise;
    }

    async cancel(accountId: string, reason = 'cancelled'): Promise<void> {
        const session = this.sessions.get(accountId);
        if (!session) return;
        // A verification already in progress owns the profile and account
        // transition. Do not remove its record or race its cleanup with a
        // timeout/cancel request.
        if (session.finishPromise) {
            await session.finishPromise.catch(() => undefined);
            return;
        }
        session.state = 'CANCELLED';
        session.error = reason;
        this.sessions.delete(accountId);
        await session.context.close().catch(() => undefined);
    }

    get(accountId: string): { state: BrowserAuthStatus; startedAt: string; error: string | null } | null {
        const session = this.sessions.get(accountId);
        return session ? { state: session.state, startedAt: session.startedAt, error: session.error } : null;
    }
}
