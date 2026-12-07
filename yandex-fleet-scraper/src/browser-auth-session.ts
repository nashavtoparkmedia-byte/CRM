import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { access, cp, mkdtemp, rm } from 'node:fs/promises';
import { chromium } from 'playwright-extra';
import type { BrowserContext, Page } from 'playwright';
import stealthPlugin from 'puppeteer-extra-plugin-stealth';
import { PrismaClient } from '@prisma/client';
import { enrollFleetSession } from './scripts/enroll-session.js';
import { verifyFleetSession } from './scripts/verify-session.js';
import { parseExpectedParkIds } from './lib/session-verifier.js';

chromium.use(stealthPlugin());

export function validateBrowserAuthRelayHeaders(
    headers: Record<string, string | string[] | undefined>,
    expected: string | undefined,
): { operatorId: string; relayId: string } | null {
    const provided = typeof headers['x-yfs-browser-auth-relay'] === 'string' ? headers['x-yfs-browser-auth-relay'] : '';
    const operator = typeof headers['x-yfs-browser-auth-operator'] === 'string' ? headers['x-yfs-browser-auth-operator'].trim() : '';
    const relayId = typeof headers['x-yfs-browser-auth-session'] === 'string' ? headers['x-yfs-browser-auth-session'].trim() : '';
    const expectedBytes = expected ? Buffer.from(expected) : null;
    const providedBytes = Buffer.from(provided);
    if (!expectedBytes || expectedBytes.length === 0 || expectedBytes.length !== providedBytes.length
        || !crypto.timingSafeEqual(expectedBytes, providedBytes)
        || !/^[A-Za-z0-9._:-]{1,128}$/u.test(operator)
        || !/^[A-Za-z0-9_-]{16,128}$/u.test(relayId)) return null;
    return { operatorId: operator, relayId };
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

/**
 * Convert verifier failures to a useful, non-sensitive API diagnostic. The
 * provider response, cookies, credentials and raw park identifiers are never
 * returned to the CRM caller.
 */
export function toPublicVerificationError(error: unknown): string {
    const rawMessage = error instanceof Error ? error.message : '';
    const message = rawMessage
        .replace(/^Fleet provider verification failed for configured park \([^)]*\): /u, '')
        .replace(/^Fleet provider verification failed: /u, '');
    if (/^Fleet session redirected to Yandex login\.$/u.test(message)) return message;
    if (/^Fleet session has no authenticated park access\.$/u.test(message)) return message;
    if (/^Fleet page has no positive authenticated UI marker\.$/u.test(message)) return message;
    if (/^Fleet verification returned a non-success HTTP status\.$/u.test(message)) return message;
    if (/^Fleet verification returned a non-JSON provider response\.$/u.test(message)) return message;
    if (/^Fleet verification returned an invalid URL\.$/u.test(message)) return message;
    if (/^Fleet verification did not remain on fleet\.yandex\.ru\.$/u.test(message)) return message;
    if (/^Fleet verification did not receive proof from the allowlisted park-access endpoint\.$/u.test(message)) return message;
    if (/^Fleet park proof is not bound to the observed provider endpoint\.$/u.test(message)) return message;
    if (/^Fleet provider did not return a valid park membership proof\.$/u.test(message)) return message;
    if (/^Fleet page did not positively prove access to expected park /u.test(message)) return 'Fleet provider did not prove access to a configured park.';
    return 'Yandex session verification failed.';
}

export function shouldSuppressCompletedFailure(
    transientState: BrowserAuthStatus | string | undefined,
    failureStartedAt: string | undefined,
    accountState: string,
    storageStateVerifiedAt: Date | null | undefined,
): boolean {
    if (transientState !== 'FAILED' || accountState !== 'ACTIVE' || !failureStartedAt || !storageStateVerifiedAt) return false;
    const failureTime = Date.parse(failureStartedAt);
    return Number.isFinite(failureTime) && failureTime <= storageStateVerifiedAt.getTime();
}

type SessionRecord = {
    accountId: string;
    operatorId: string;
    relayId: string;
    profileDir: string;
    context: BrowserContext;
    page: Page;
    state: BrowserAuthStatus;
    startedAt: string;
    error: string | null;
    finishPromise: Promise<void> | null;
    timeout: NodeJS.Timeout | null;
};

type CompletedFailure = {
    operatorId: string;
    relayId: string;
    failedAt: string;
    error: string;
};

const MAX_INPUT_TEXT = 512;
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const START_REBIND_GRACE_MS = 10 * 1000;

export function isLoginCeremonyUrl(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl);
        if (url.protocol !== 'https:' || !['fleet.yandex.ru', 'passport.yandex.ru'].includes(url.hostname)) return false;
        if (/^\/pwl-yandex\/auth(?:\/|$)/u.test(url.pathname)) {
            return url.origin === 'https://passport.yandex.ru';
        }
        return /^\/(?:$|login(?:\/|$)|auth(?:\/|$)|oauth(?:\/|$)|passport(?:\/|$))/u.test(url.pathname);
    } catch { return false; }
}

export function isBlockedOperationalUrl(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl);
        return url.hostname === 'fleet.yandex.ru'
            && /^\/(?:map|drivers|contractors|orders|api\/(?:v1\/)?(?:parks|drivers|contractors|orders))(?:\/|$)/u.test(url.pathname);
    } catch { return true; }
}

export function isAllowedLoginRequest(rawUrl: string, method = 'GET'): boolean {
    try {
        const url = new URL(rawUrl);
        if (url.protocol === 'https:' && url.hostname === 'passport.yandex.ru') return true;
        if (url.protocol === 'https:' && ['yastatic.net', 'avatars.mds.yandex.net'].includes(url.hostname)) return true;
        if (url.hostname !== 'fleet.yandex.ru' || url.protocol !== 'https:') return false;
        // Fleet renders the unauthenticated login shell only after these
        // read-only identity/park bootstrap calls complete. Blocking them
        // makes the provider shell report "Что-то пошло не так" before the
        // user can follow the official Yandex ID login flow. Keep the
        // allowance exact; do not open the operational Fleet API surface.
        // The observed provider tuple is GET + default HTTPS port + no query.
        if (method === 'GET' && url.port === '' && url.search === ''
            && (url.pathname === '/api/fleet/ui/v1/parks/users/profile'
                || url.pathname === '/api/fleet/ui/v1/user/parks')) return true;
        return isLoginCeremonyUrl(rawUrl)
            || /^\/(?:_next|static|assets|favicon(?:\.ico)?|api\/(?:auth|login|oauth))(?:\/|$)/u.test(url.pathname);
    } catch { return false; }
}

/**
 * Redirect targets are checked before Chromium receives the redirect. This is
 * intentionally separate from isAllowedLoginRequest so a same-origin login
 * page cannot bounce the relay into Fleet operational pages or an API.
 */
export function isAllowedLoginRedirect(rawFromUrl: string, rawToUrl: string, status: number): boolean {
    if (status < 300 || status >= 400) return true;
    try {
        const target = new URL(rawToUrl, rawFromUrl);
        return isAllowedLoginRequest(target.href);
    } catch { return false; }
}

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
    private readonly completedFailures = new Map<string, CompletedFailure>();
    private readonly starting = new Set<string>();
    private readonly retiredRelayIds = new Set<string>();

    constructor(private readonly prisma: PrismaClient) {}

    async start(accountId: string, operatorId: string, relayId: string): Promise<{ started: boolean; status: BrowserAuthStatus; relayId: string }> {
        const existing = this.sessions.get(accountId);
        if (existing && existing.operatorId !== operatorId) throw new Error('A Yandex login session is already owned by another operator.');
        // If the CRM response was lost after YFS registered the session, the
        // same verified Staff operator may recover the live session with the
        // fresh nonce from its retry. Never rebind an active verification or a
        // newly-started session, and retire the abandoned nonce first.
        if (existing && existing.relayId !== relayId) {
            if (this.retiredRelayIds.has(relayId)) throw new Error('The browser authorization session has expired; refresh and start again.');
            const age = Date.now() - Date.parse(existing.startedAt);
            if (existing.state !== 'RUNNING' || !Number.isFinite(age) || age < START_REBIND_GRACE_MS) {
                throw new Error('A Yandex login session is already owned by another operator.');
            }
            this.retireRelay(existing.relayId);
            existing.relayId = relayId;
            return { started: false, status: existing.state, relayId: existing.relayId };
        }
        if (existing) return { started: false, status: existing.state, relayId: existing.relayId };
        if (this.retiredRelayIds.has(relayId)) throw new Error('The browser authorization session has expired; refresh and start again.');
        this.completedFailures.delete(accountId);
        if (this.starting.has(accountId)) throw new Error('A Yandex login session is already starting.');
        this.starting.add(accountId);

        try {
            const account = await this.prisma.account.findUnique({ where: { id: accountId }, select: { id: true } });
            if (!account) throw new Error('YFS account was not found.');

            const sourceProfileDir = process.env.YFS_PROFILE_DIR?.trim() || path.join(process.cwd(), '.bot_profile');
            // Never drive the mounted profile directly. A canceled or expired
            // ceremony must not persist unverified cookies/localStorage.
            const profileDir = await mkdtemp(path.join(os.tmpdir(), 'yfs-browser-auth-'));
            try {
                await access(sourceProfileDir);
                await cp(sourceProfileDir, profileDir, { recursive: true, force: true });
            } catch {
                // A first login starts from the empty temporary profile.
            }
            let context: BrowserContext;
            try {
                context = await chromium.launchPersistentContext(profileDir, {
                headless: true,
                args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
                locale: 'ru-RU',
                viewport: { width: 1280, height: 800 },
                ignoreDefaultArgs: ['--enable-automation'],
                serviceWorkers: 'block',
                });
            } catch (error) {
                await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
                throw error;
            }
            let activeSession: SessionRecord | null = null;
            let page: Page;
            try {
                await context.addInitScript("Object.defineProperty(navigator, 'webdriver', {get: () => undefined})");
                await context.addInitScript(`(() => {
                    Object.defineProperty(window, 'open', { value: () => null, configurable: false, writable: false });
                    const denyWorker = () => { throw new DOMException('Workers are disabled during Yandex authorization.', 'SecurityError'); };
                    Object.defineProperty(window, 'Worker', { value: denyWorker, configurable: false, writable: false });
                    Object.defineProperty(window, 'SharedWorker', { value: denyWorker, configurable: false, writable: false });
                    // WebTransport uses a browser connector outside both the
                    // URL-loader Fetch path and Playwright's WebSocket route.
                    // The login ceremony does not require it, so deny it
                    // before provider scripts can create a session.
                    Object.defineProperty(window, 'WebTransport', { value: denyWorker, configurable: false, writable: false });
                    // A meta CSP is defense in depth only when installed in the
                    // actual document head; never append it outside <head>,
                    // where Chromium ignores it. The browser-level Fetch and
                    // frame guards remain authoritative for parser-start races.
                    if (document.head) {
                        const policy = document.createElement('meta');
                        policy.httpEquiv = 'Content-Security-Policy';
                        policy.content = "connect-src https://fleet.yandex.ru https://passport.yandex.ru https://yastatic.net https://avatars.mds.yandex.net; frame-src https://fleet.yandex.ru https://passport.yandex.ru https://yastatic.net https://avatars.mds.yandex.net; worker-src 'none'; child-src https://fleet.yandex.ru https://passport.yandex.ru https://yastatic.net https://avatars.mds.yandex.net";
                        document.head.appendChild(policy);
                    }
                    document.addEventListener('click', event => {
                        const target = event.target instanceof Element ? event.target.closest('a[target],form[target]') : null;
                        if (target && target.getAttribute('target') && target.getAttribute('target') !== '_self') event.preventDefault();
                    }, true);
                })()`);
                // Chromium WebSocket handshakes bypass the URL-loader Fetch
                // interception path. Do not permit a socket during the login
                // ceremony; Yandex login is handled by ordinary HTTPS traffic,
                // and this keeps the relay fail-closed for every socket origin.
                await context.routeWebSocket(() => true, ws => {
                    void ws.close({ code: 1008, reason: 'WebSocket is disabled during authorization.' }).catch(() => undefined);
                });
                // A browser-level Fetch controller covers the primary page,
                // redirects, OOPIFs and workers before their first network
                // request. Playwright route interception is intentionally not
                // layered here: its redirect continuation skips user handlers.
                const browser = context.browser();
                if (!browser) throw new Error('Chromium browser controller is unavailable.');
                const cdp = await browser.newBrowserCDPSession();
                await cdp.send('Fetch.enable', {
                    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
                });
                cdp.on('Fetch.requestPaused', (event: {
                    requestId: string;
                    request: { url: string; method: string };
                }) => {
                    void (async () => {
                        try {
                            const target = new URL(event.request.url);
                            if (!isAllowedLoginRequest(target.href, event.request.method)) {
                                if (isBlockedOperationalUrl(target.href) && activeSession?.state === 'RUNNING') {
                                    void this.finish(accountId, operatorId, activeSession.relayId).catch(() => undefined);
                                }
                                await cdp.send('Fetch.failRequest', {
                                    requestId: event.requestId,
                                    errorReason: 'BlockedByClient',
                                });
                                return;
                            }
                            await cdp.send('Fetch.continueRequest', { requestId: event.requestId });
                        } catch {
                            await cdp.send('Fetch.failRequest', {
                                requestId: event.requestId,
                                errorReason: 'BlockedByClient',
                            }).catch(() => undefined);
                        }
                    })();
                });
                context.on('page', page => {
                if (context.pages().length > 1) {
                    // Popup creation is denied by the init script; this is a
                    // defense-in-depth close before any popup navigation can
                    // become visible to the relay.
                    void page.close().catch(() => undefined);
                    return;
                }
                page.on('download', download => { void download.cancel().catch(() => undefined); });
                });
                page = context.pages()[0] ?? await context.newPage();
                page.on('download', download => { void download.cancel().catch(() => undefined); });
            } catch (error) {
                await context.close().catch(() => undefined);
                await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
                throw error;
            }
            const session: SessionRecord = {
            accountId,
            operatorId,
                relayId,
            profileDir,
            context,
            page,
            state: 'RUNNING',
            startedAt: new Date().toISOString(),
            error: null,
            finishPromise: null,
            timeout: null,
            };
            activeSession = session;
            this.sessions.set(accountId, session);
            page.on('framenavigated', frame => {
                if (frame !== page.mainFrame() || this.sessions.get(accountId) !== session) return;
                try {
                    const pathname = new URL(frame.url()).pathname;
                    // Once Fleet has left the login ceremony for an operational
                    // view, stop relaying arbitrary UI and immediately hand the
                    // profile to the existing enrollment/verifier contract.
                    if (!isLoginCeremonyUrl(frame.url()) && session.state === 'RUNNING') {
                        void this.finish(accountId, operatorId, session.relayId).catch(() => undefined);
                    }
                } catch { /* malformed navigation is rejected by the route guard */ }
            });
            try {
                await page.goto('https://fleet.yandex.ru/', { waitUntil: 'domcontentloaded', timeout: 30_000 });
            } catch {
                // The provider page remains available for manual retry in the relay.
            }
            session.timeout = setTimeout(() => {
                if (this.sessions.get(accountId) === session) void this.cancel(accountId, operatorId, session.relayId, 'login session expired');
            }, LOGIN_TIMEOUT_MS);
            session.timeout.unref?.();
            return { started: true, status: session.state, relayId: session.relayId };
        } finally {
            this.starting.delete(accountId);
        }
    }

    private owned(accountId: string, operatorId: string, relayId: string): SessionRecord | null {
        const session = this.sessions.get(accountId);
        return session && session.operatorId === operatorId && session.relayId === relayId ? session : null;
    }

    private clearTimeout(session: SessionRecord): void {
        if (session.timeout) clearTimeout(session.timeout);
        session.timeout = null;
    }

    private async cleanupProfile(session: SessionRecord): Promise<void> {
        await rm(session.profileDir, { recursive: true, force: true }).catch(() => undefined);
    }

    private retireRelay(relayId: string): void {
        this.retiredRelayIds.add(relayId);
        while (this.retiredRelayIds.size > 1024) {
            const oldest = this.retiredRelayIds.values().next().value;
            if (typeof oldest !== 'string') break;
            this.retiredRelayIds.delete(oldest);
        }
    }

    private framesAreSafe(page: Page): boolean {
        return page.frames().every(frame => isAllowedLoginRequest(frame.url()));
    }

    async screenshot(accountId: string, operatorId: string, relayId: string): Promise<Buffer | null> {
        const session = this.owned(accountId, operatorId, relayId);
        if (!session || session.state !== 'RUNNING' || !this.framesAreSafe(session.page)) return null;
        if (!isLoginCeremonyUrl(session.page.url())) return null;
        return session.page.screenshot({ type: 'jpeg', quality: 72 });
    }

    async input(accountId: string, operatorId: string, relayId: string, input: BrowserAuthInput): Promise<void> {
        const session = this.owned(accountId, operatorId, relayId);
        if (!session || session.state !== 'RUNNING') throw new Error('No active Yandex login session.');
        if (!isLoginCeremonyUrl(session.page.url())) throw new Error('Yandex login ceremony has ended.');
        if (!this.framesAreSafe(session.page)) throw new Error('Yandex login page contains an unauthorized frame.');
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

    async finish(accountId: string, operatorId: string, relayId: string): Promise<void> {
        const session = this.owned(accountId, operatorId, relayId);
        if (!session) throw new Error('No active Yandex login session.');
        if (session.finishPromise) return session.finishPromise;
        if (session.state !== 'RUNNING') throw new Error('Yandex login session is no longer active.');
        session.finishPromise = (async () => {
            session.state = 'VERIFYING';
            this.clearTimeout(session);
            await session.context.close().catch(() => undefined);
            try {
                const parkIds = parseExpectedParkIds(process.env.YFS_EXPECTED_PARK_IDS);
                if (parkIds.length !== 6) throw new Error('YFS_EXPECTED_PARK_IDS must contain exactly six unique park identifiers.');
                const enrollmentRevision = await enrollFleetSession(accountId, session.profileDir);
                await verifyFleetSession(accountId, parkIds, enrollmentRevision);
                session.state = 'ACTIVE';
                this.completedFailures.delete(accountId);
            } catch (error: unknown) {
                session.error = toPublicVerificationError(error);
                this.completedFailures.set(accountId, {
                    operatorId,
                    relayId: session.relayId,
                    failedAt: new Date().toISOString(),
                    error: session.error,
                });
                console.warn(`[BrowserAuth] ${session.error}`);
                session.state = 'FAILED';
                throw error;
            } finally {
                this.retireRelay(session.relayId);
                this.sessions.delete(accountId);
                await this.cleanupProfile(session);
            }
        })();
        return session.finishPromise;
    }

    async cancel(accountId: string, operatorId: string, relayId: string, reason = 'cancelled'): Promise<'CANCELLED' | 'ACTIVE' | 'FAILED'> {
        const session = this.owned(accountId, operatorId, relayId);
        if (!session) return 'CANCELLED';
        // A verification already in progress owns the profile and account
        // transition. Do not remove its record or race its cleanup with a
        // timeout/cancel request.
        if (session.finishPromise) {
            await session.finishPromise.catch(() => undefined);
            if (session.state === 'ACTIVE') return 'ACTIVE';
            if (session.state === 'FAILED') return 'FAILED';
            return 'CANCELLED';
        }
        session.state = 'CANCELLED';
        session.error = reason;
        this.clearTimeout(session);
        await session.context.close().catch(() => undefined);
        await this.cleanupProfile(session);
        this.retireRelay(session.relayId);
        if (this.sessions.get(accountId) === session) this.sessions.delete(accountId);
        return 'CANCELLED';
    }

    get(accountId: string, operatorId: string, relayId: string): { state: BrowserAuthStatus; startedAt: string; error: string | null } | null {
        const session = this.owned(accountId, operatorId, relayId);
        if (session) return { state: session.state, startedAt: session.startedAt, error: session.error };
        const failure = this.completedFailures.get(accountId);
        if (failure && failure.operatorId === operatorId && failure.relayId === relayId) {
            return { state: 'FAILED', startedAt: failure.failedAt, error: failure.error };
        }
        return null;
    }
}
