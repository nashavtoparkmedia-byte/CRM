import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import { PrismaClient } from '@prisma/client';
import { enrollFleetSession } from './scripts/enroll-session.js';
import { verifyFleetSession } from './scripts/verify-session.js';

chromium.use(stealthPlugin());

export function validateBrowserAuthRelayHeaders(
    headers: Record<string, string | string[] | undefined>,
    expected: string | undefined,
): string | null {
    const provided = typeof headers['x-yfs-browser-auth-relay'] === 'string' ? headers['x-yfs-browser-auth-relay'] : '';
    const operator = typeof headers['x-yfs-browser-auth-operator'] === 'string' ? headers['x-yfs-browser-auth-operator'].trim() : '';
    const expectedBytes = expected ? Buffer.from(expected) : null;
    const providedBytes = Buffer.from(provided);
    if (!expectedBytes || expectedBytes.length === 0 || expectedBytes.length !== providedBytes.length
        || !crypto.timingSafeEqual(expectedBytes, providedBytes)
        || !/^[A-Za-z0-9._:-]{1,128}$/u.test(operator)) return null;
    return operator;
}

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
    operatorId: string;
    profileDir: string;
    context: BrowserContext;
    page: Page;
    state: BrowserAuthStatus;
    startedAt: string;
    error: string | null;
    finishPromise: Promise<void> | null;
    timeout: NodeJS.Timeout | null;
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
    private readonly starting = new Set<string>();

    constructor(private readonly prisma: PrismaClient) {}

    async start(accountId: string, operatorId: string): Promise<{ started: boolean; status: BrowserAuthStatus }> {
        const existing = this.sessions.get(accountId);
        if (existing && existing.operatorId !== operatorId) throw new Error('A Yandex login session is already owned by another operator.');
        if (existing) return { started: false, status: existing.state };
        if (this.starting.has(accountId)) throw new Error('A Yandex login session is already starting.');
        this.starting.add(accountId);

        try {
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
            await context.route('**/*', async route => {
                try {
                    const target = new URL(route.request().url());
                    const allowed = target.protocol === 'https:' && (
                        target.hostname === 'fleet.yandex.ru'
                        || target.hostname === 'passport.yandex.ru'
                        || target.hostname === 'yastatic.net'
                        || target.hostname === 'avatars.mds.yandex.net'
                    );
                    if (allowed) return route.continue();
                } catch { /* reject malformed targets */ }
                return route.abort('blockedbyclient');
            });
            await context.addInitScript("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})");
            context.on('page', page => {
                page.on('download', download => { void download.cancel().catch(() => undefined); });
                if (context.pages().length > 1) void page.close().catch(() => undefined);
            });
            const page = context.pages()[0] ?? await context.newPage();
            page.on('download', download => { void download.cancel().catch(() => undefined); });
            const session: SessionRecord = {
            accountId,
            operatorId,
            profileDir,
            context,
            page,
            state: 'RUNNING',
            startedAt: new Date().toISOString(),
            error: null,
            finishPromise: null,
            timeout: null,
            };
            this.sessions.set(accountId, session);
            page.on('framenavigated', frame => {
                if (frame !== page.mainFrame() || this.sessions.get(accountId) !== session) return;
                try {
                    const pathname = new URL(frame.url()).pathname;
                    // Once Fleet has left the login ceremony for an operational
                    // view, stop relaying arbitrary UI and immediately hand the
                    // profile to the existing enrollment/verifier contract.
                    if (/^\/(?:map|drivers)(?:\/|$)/u.test(pathname) && session.state === 'RUNNING') {
                        void this.finish(accountId, operatorId).catch(() => undefined);
                    }
                } catch { /* malformed navigation is rejected by the route guard */ }
            });
            try {
                await page.goto('https://fleet.yandex.ru/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
            } catch {
                // The provider page remains available for manual retry in the relay.
            }
            session.timeout = setTimeout(() => {
                if (this.sessions.get(accountId) === session) void this.cancel(accountId, operatorId, 'login session expired');
            }, LOGIN_TIMEOUT_MS);
            session.timeout.unref?.();
            return { started: true, status: session.state };
        } finally {
            this.starting.delete(accountId);
        }
    }

    private owned(accountId: string, operatorId: string): SessionRecord | null {
        const session = this.sessions.get(accountId);
        return session && session.operatorId === operatorId ? session : null;
    }

    private clearTimeout(session: SessionRecord): void {
        if (session.timeout) clearTimeout(session.timeout);
        session.timeout = null;
    }

    async screenshot(accountId: string, operatorId: string): Promise<Buffer | null> {
        const session = this.owned(accountId, operatorId);
        if (!session || session.state !== 'RUNNING') return null;
        return session.page.screenshot({ type: 'jpeg', quality: 72 });
    }

    async input(accountId: string, operatorId: string, input: BrowserAuthInput): Promise<void> {
        const session = this.owned(accountId, operatorId);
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

    async finish(accountId: string, operatorId: string): Promise<void> {
        const session = this.owned(accountId, operatorId);
        if (!session) throw new Error('No active Yandex login session.');
        if (session.finishPromise) return session.finishPromise;
        session.finishPromise = (async () => {
            session.state = 'VERIFYING';
            this.clearTimeout(session);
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

    async cancel(accountId: string, operatorId: string, reason = 'cancelled'): Promise<void> {
        const session = this.owned(accountId, operatorId);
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
        this.clearTimeout(session);
        this.sessions.delete(accountId);
        await session.context.close().catch(() => undefined);
    }

    get(accountId: string, operatorId: string): { state: BrowserAuthStatus; startedAt: string; error: string | null } | null {
        const session = this.owned(accountId, operatorId);
        return session ? { state: session.state, startedAt: session.startedAt, error: session.error } : null;
    }
}
