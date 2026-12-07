import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { PrismaClient } from '@prisma/client';
import crypto from 'crypto';
import fs from 'node:fs';
import client from 'prom-client';
import { createCheckHistoryQueueV1, createFleetRedisV1 } from './infrastructure/bullmq.js';
import { BrowserAuthSessionManager, shouldSuppressCompletedFailure, toPublicVerificationError, validateBrowserAuthInput, validateBrowserAuthRelayHeaders } from './browser-auth-session.js';

const prisma = new PrismaClient();
const fastify = Fastify({ logger: true });
const browserAuthSessions = new BrowserAuthSessionManager(prisma);

// Admin API DTO: provider session material is never serialized to callers.
const accountAdminMetadataSelect = {
    id: true, name: true, state: true, healthScore: true, failureStreak: true,
    lastKnownChecksLeft: true, lastSuccessAt: true, lastFailureAt: true,
    storageStateUpdatedAt: true, storageStateVerifiedAt: true, verifiedParkIds: true,
} as const;

const checksQueue = createCheckHistoryQueueV1();

// Direct Redis client for driver-action task state. Result lives 1h.
const redis = createFleetRedisV1();
const DRIVER_ACTION_TTL_SEC = 3600;
const driverActionKey = (taskId: string) => `driver-action:${taskId}`;

// Metrics Setup
const register = new client.Registry();
client.collectDefaultMetrics({ register });

const checksTotal = new client.Counter({
    name: 'scraper_checks_total',
    help: 'Total number of check requests received'
});
const activeAccountsGauge = new client.Gauge({
    name: 'scraper_active_accounts',
    help: 'Number of active accounts in the pool'
});
const accountStateGauge = new client.Gauge({
    name: 'scraper_account_state_total',
    help: 'Count of accounts by state',
    labelNames: ['state']
});
const queueJobsGauge = new client.Gauge({
    name: 'scraper_queue_jobs_total',
    help: 'Count of jobs in the queue by status',
    labelNames: ['status']
});
const checksFailedTotal = new client.Gauge({
    name: 'scraper_checks_failed_total',
    help: 'Total number of failed checks by error code',
    labelNames: ['errorCode']
});

register.registerMetric(checksTotal);
register.registerMetric(activeAccountsGauge);
register.registerMetric(accountStateGauge);
register.registerMetric(queueJobsGauge);
register.registerMetric(checksFailedTotal);

async function updateMetrics() {
    // 1. Account States
    const stateGroups = await prisma.account.groupBy({
        by: ['state'],
        _count: { id: true }
    });

    const states = ['ACTIVE', 'NEED_REAUTH', 'CAPTCHA', 'LOCKED', 'DISABLED'];
    for (const s of states) accountStateGauge.set({ state: s }, 0);

    let activeCount = 0;
    for (const g of stateGroups) {
        accountStateGauge.set({ state: g.state }, g._count.id);
        if (g.state === 'ACTIVE') activeCount = g._count.id;
    }
    activeAccountsGauge.set(activeCount);

    // 2. Queue Stats
    const counts = await checksQueue.getJobCounts('wait', 'active', 'completed', 'failed', 'delayed');
    queueJobsGauge.set({ status: 'wait' }, counts.wait || 0);
    queueJobsGauge.set({ status: 'active' }, counts.active || 0);
    queueJobsGauge.set({ status: 'completed' }, counts.completed || 0);
    queueJobsGauge.set({ status: 'failed' }, counts.failed || 0);
    queueJobsGauge.set({ status: 'delayed' }, counts.delayed || 0);

    // 3. Failed Checks by error code
    const failedGroups = await prisma.check.groupBy({
        by: ['errorCode'],
        where: { status: 'FAILED' },
        _count: { id: true }
    });
    for (const g of failedGroups) {
        checksFailedTotal.set({ errorCode: g.errorCode || 'UNKNOWN' }, g._count.id);
    }
}

// Helper to generate idempotency key
function generateIdempotencyKey(accountId: string, license: string): string {
    const today = new Date().toISOString().split('T')[0];
    const hash = crypto.createHash('sha256').update(`${accountId}:${license}:${today}`).digest('hex');
    return hash;
}

// POST /api/checks
fastify.post('/api/checks', async (request, reply) => {
    const { license, priority = 'NORMAL', idempotencyKey: providedKey, metadata, crmDriverId } = request.body as any;
    // Merge crmDriverId into metadata so it flows through to webhook
    const effectiveMetadata = JSON.stringify({ ...(metadata || {}), crmDriverId: crmDriverId || null });

    if (!license) {
        return reply.status(400).send({ error: 'Missing license' });
    }

    checksTotal.inc();

    // Account Dispatcher logic: Find an ACTIVE account, ordered by least failureStreak and highest healthScore
    const activeAccounts = await prisma.account.findMany({
        where: { state: 'ACTIVE', storageStateEncrypted: { not: null }, storageStateVerifiedAt: { not: null }, verifiedParkIds: { not: null } },
        orderBy: [
            { healthScore: 'desc' },
            { failureStreak: 'asc' },
            { lastSuccessAt: 'desc' }
        ]
    });

    if (activeAccounts.length === 0) {
        return reply.status(503).send({ error: 'SERVICE_UNAVAILABLE: No active accounts available to process the request' });
    }

    // Simple Round-Robin or Pick Best (currently picks best based on query sorting)
    const selectedAccount = activeAccounts[0] as { id: string };
    const accountId = selectedAccount.id;

    const idempotencyKey = providedKey || generateIdempotencyKey(accountId, license);

    // Check if check already exists (by idempotency key for same license+account+day)
    let check = await prisma.check.findUnique({
        where: { idempotencyKey }
    });

    if (check) {
        if (check.status === 'QUEUED' || check.status === 'RUNNING') {
            // Already in progress — return existing (idempotent)
            return { checkId: check.id, status: check.status, assignedAccountId: accountId };
        }

        if (check.status === 'FAILED') {
            // Failed previously — reset and re-queue
            check = await prisma.check.update({
                where: { id: check.id },
                data: {
                    status: 'QUEUED',
                    errorCode: null,
                    errorMessage: null,
                    startedAt: null,
                    finishedAt: null,
                    metadata: effectiveMetadata,
                },
            });

            // Remove old BullMQ job (it may be in 'failed' state)
            const oldJob = await checksQueue.getJob(idempotencyKey);
            if (oldJob) await oldJob.remove().catch(() => { });

            const priorityNumber = priority === 'HIGH' ? 1 : priority === 'LOW' ? 10 : 5;
            await checksQueue.add('process-check', { checkId: check.id, crmDriverId: crmDriverId || null }, {
                jobId: idempotencyKey,
                priority: priorityNumber,
                attempts: 3,
                backoff: { type: 'exponential', delay: 5000 }
            });

            return { checkId: check.id, status: 'QUEUED', assignedAccountId: accountId, retried: true };
        }

        // COMPLETED / SUCCESS — return existing result
        return { checkId: check.id, status: check.status, assignedAccountId: accountId };
    }

    // Create brand new check
    check = await prisma.check.create({
        data: {
            accountId,
            license,
            idempotencyKey,
            priority,
            metadata: effectiveMetadata
        }
    });

    const priorityNumber = priority === 'HIGH' ? 1 : priority === 'LOW' ? 10 : 5;
    await checksQueue.add('process-check', { checkId: check.id, crmDriverId: crmDriverId || null }, {
        jobId: idempotencyKey,
        priority: priorityNumber,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 }
    });

    return { checkId: check.id, status: check.status, assignedAccountId: accountId };
});

// GET /api/checks/:id
fastify.get('/api/checks/:id', async (request, reply) => {
    const { id } = request.params as any;

    const check = await prisma.check.findUnique({
        where: { id },
        include: { result: true }
    });

    if (!check) {
        return reply.status(404).send({ error: 'Check not found' });
    }

    return {
        checkId: check.id,
        status: check.status,
        createdAt: check.createdAt,
        startedAt: check.startedAt,
        finishedAt: check.finishedAt,
        error: check.errorMessage || check.errorCode,
        result: check.result?.resultJson ? JSON.parse(check.result.resultJson) : null
    };
});

// Admin / Accounts
fastify.get('/admin/accounts', async () => {
    return prisma.account.findMany({
        select: {
            id: true, name: true, state: true, healthScore: true, failureStreak: true, lastKnownChecksLeft: true, lastSuccessAt: true, lastFailureAt: true
        }
    });
});

fastify.post('/admin/accounts', async (request, reply) => {
    const { name } = request.body as any;
    if (!name) return reply.status(400).send({ error: 'Name is required' });

    const account = await prisma.account.create({
        data: { name, state: 'NEED_REAUTH' }, // New accounts need auth before becoming ACTIVE
        select: accountAdminMetadataSelect,
    });
    await updateMetrics();
    return account;
});

fastify.put('/admin/accounts/:id/state', async (request, reply) => {
    const { id } = request.params as any;
    const { state } = request.body as any;

    const account = await prisma.account.findUnique({
        where: { id },
        select: { id: true, state: true, storageStateEncrypted: true, storageStateVerifiedAt: true, verifiedParkIds: true },
    });
    if (!account) return reply.status(404).send({ error: 'Account not found' });

    // ACTIVE is reserved for the read-only provider verifier. The admin state
    // endpoint must not become a force-activation backdoor.
    if (state === 'ACTIVE' && (!account.storageStateEncrypted || !account.storageStateVerifiedAt || !account.verifiedParkIds)) {
        return reply.status(400).send({ error: 'Cannot set state to ACTIVE before provider session verification.' });
    }

    const updated = await prisma.account.update({
        where: { id },
        data: { state },
        select: accountAdminMetadataSelect,
    });

    await updateMetrics();
    return updated;
});

// Browser-only Yandex login relay. These routes are reachable only on the
// internal Compose network; CRM exposes them through its Staff-protected API
// route. The relay never accepts credentials as form fields and never persists
// screenshots or input events.
function parseVerifiedParkIds(raw: string | null): string[] {
    if (!raw) return [];
    try {
        const ids = JSON.parse(raw);
        return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? ids : [];
    } catch {
        return [];
    }
}

function browserAuthAccountId(): string {
    const accountId = process.env.YFS_ACCOUNT_ID?.trim();
    if (!accountId) throw new Error('YFS_ACCOUNT_ID is not configured.');
    return accountId;
}

function browserAuthRelayOperator(request: { headers: Record<string, string | string[] | undefined> }, reply: { code: (status: number) => { send: (body: unknown) => unknown } }): { operatorId: string; relayId: string } | null {
    let relaySecret: string | undefined;
    try { relaySecret = fs.readFileSync('/run/secrets/yfs_browser_auth_relay', 'utf8').trim(); } catch { relaySecret = undefined; }
    const identity = validateBrowserAuthRelayHeaders(request.headers, relaySecret);
    if (!identity) reply.code(401).send({ error: 'Browser authorization relay is not authenticated.' });
    return identity;
}

fastify.get('/admin/browser-auth/status', async (request, reply) => {
    try {
        const operatorId = browserAuthRelayOperator(request, reply);
        if (!operatorId) return;
        const accountId = browserAuthAccountId();
        const account = await prisma.account.findUnique({
            where: { id: accountId },
            select: { id: true, name: true, state: true, storageStateUpdatedAt: true, storageStateVerifiedAt: true, verifiedParkIds: true },
        });
        if (!account) return reply.code(404).send({ error: 'YFS account was not found.' });
        const transient = browserAuthSessions.get(accountId, operatorId.operatorId, operatorId.relayId);
        // A later canonical verify:session can succeed after the relay session
        // has already been cleaned up. Do not let its cached failure shadow an
        // ACTIVE account with a newer provider verification timestamp.
        const effectiveTransient = shouldSuppressCompletedFailure(
            transient?.state,
            transient?.startedAt,
            account.state,
            account.storageStateVerifiedAt,
        ) ? null : transient;
        return {
            accountId: account.id,
            name: account.name,
            state: effectiveTransient?.state || account.state,
            startedAt: effectiveTransient?.startedAt || null,
            error: effectiveTransient?.error || null,
            storageStateUpdatedAt: account.storageStateUpdatedAt,
            storageStateVerifiedAt: account.storageStateVerifiedAt,
            verifiedParkIds: parseVerifiedParkIds(account.verifiedParkIds),
            expectedParkIds: (process.env.YFS_EXPECTED_PARK_IDS || '')
                .split(',').map(value => value.trim()).filter(Boolean),
        };
    } catch (error: unknown) {
        return reply.code(503).send({ error: 'YFS status unavailable.' });
    }
});

fastify.post('/admin/browser-auth/start', async (request, reply) => {
    try {
        const operatorId = browserAuthRelayOperator(request, reply);
        if (!operatorId) return;
        const result = await browserAuthSessions.start(browserAuthAccountId(), operatorId.operatorId, operatorId.relayId);
        return reply.code(result.started ? 201 : 200).send(result);
    } catch (error: unknown) {
        return reply.code(409).send({ error: 'Unable to start Yandex login.' });
    }
});

fastify.get('/admin/browser-auth/screenshot', async (request, reply) => {
    try {
        const operatorId = browserAuthRelayOperator(request, reply);
        if (!operatorId) return;
        const image = await browserAuthSessions.screenshot(browserAuthAccountId(), operatorId.operatorId, operatorId.relayId);
        if (!image) return reply.code(404).send({ error: 'No active Yandex login session.' });
        return reply.send({ mimeType: 'image/jpeg', image: image.toString('base64') });
    } catch (error: unknown) {
        return reply.code(503).send({ error: 'Browser screenshot unavailable.' });
    }
});

fastify.post('/admin/browser-auth/input', async (request, reply) => {
    try {
        const operatorId = browserAuthRelayOperator(request, reply);
        if (!operatorId) return;
        await browserAuthSessions.input(browserAuthAccountId(), operatorId.operatorId, operatorId.relayId, validateBrowserAuthInput(request.body));
        return reply.send({ ok: true });
    } catch (error: unknown) {
        return reply.code(409).send({ error: 'Browser input rejected.' });
    }
});

fastify.post('/admin/browser-auth/finish', async (request, reply) => {
    try {
        const operatorId = browserAuthRelayOperator(request, reply);
        if (!operatorId) return;
        await browserAuthSessions.finish(browserAuthAccountId(), operatorId.operatorId, operatorId.relayId);
        return reply.send({ ok: true, state: 'ACTIVE' });
    } catch (error: unknown) {
        const reason = toPublicVerificationError(error);
        request.log.warn({ reason }, 'Yandex session verification failed');
        return reply.code(409).send({ ok: false, state: 'NEED_REAUTH', error: reason });
    }
});

fastify.post('/admin/browser-auth/cancel', async (request, reply) => {
    const operatorId = browserAuthRelayOperator(request, reply);
    if (!operatorId) return;
    const state = await browserAuthSessions.cancel(browserAuthAccountId(), operatorId.operatorId, operatorId.relayId);
    return reply.send({ ok: true, state });
});

// Admin / Queue Stats
fastify.get('/admin/stats', async () => {
    const counts = await checksQueue.getJobCounts('wait', 'active', 'completed', 'failed', 'delayed');
    return counts;
});

// ─────────────────────────────────────────────────────────────────────────────
// Driver-Actions endpoints — used by gravity-mvp /api/webhooks/bot to
// execute "Цена / Завершить / Отменить" on a driver's live Yandex order.
//
// Both endpoints reuse the existing BullMQ 'check-history' queue (job name
// 'driver-action'). The worker dispatcher discriminates by job.data.kind.
// Result state is mirrored into a Redis key with 1h TTL for fast polling.
// ─────────────────────────────────────────────────────────────────────────────

type DriverActionKind = 'GET_PRICE' | 'COMPLETE_ORDER' | 'CANCEL_ORDER';

interface DriverActionState {
    taskId: string;
    kind: DriverActionKind;
    driverYandexId: string;
    parkId: string;
    reason: string | null;
    status: 'PENDING' | 'DONE' | 'FAILED' | 'TIMEOUT' | 'NEEDS_REASON_PROBE' | 'ESCALATED_TO_MANAGER';
    result?: any;
    errorMessage?: string;
    createdAt: number;
    completedAt?: number;
}

fastify.post('/api/driver-actions', async (request, reply) => {
    const { kind, driverYandexId, parkId, reason } = (request.body as any) || {};
    if (!kind || !driverYandexId || !parkId) {
        return reply.code(400).send({ error: 'kind, driverYandexId, parkId are required' });
    }
    if (!['GET_PRICE', 'COMPLETE_ORDER', 'CANCEL_ORDER'].includes(kind)) {
        return reply.code(400).send({ error: `unknown kind: ${kind}` });
    }
    if (!/^[a-f0-9]{24,}$/.test(driverYandexId)) {
        return reply.code(400).send({ error: 'driverYandexId must be a hex string ≥ 24 chars' });
    }

    const taskId = crypto.randomUUID();
    const state: DriverActionState = {
        taskId,
        kind,
        driverYandexId,
        parkId,
        reason: reason || null,
        status: 'PENDING',
        createdAt: Date.now(),
    };
    await redis.set(driverActionKey(taskId), JSON.stringify(state), 'EX', DRIVER_ACTION_TTL_SEC);
    await checksQueue.add('driver-action', { kind, taskId, driverYandexId, parkId, reason: reason || null }, {
        removeOnComplete: 200,
        removeOnFail: 200,
    });
    fastify.log.info({ taskId, kind, driverYandexId, parkId }, 'driver-action enqueued');
    return reply.code(202).send({ taskId, status: 'PENDING' });
});

fastify.get('/api/driver-actions/:taskId', async (request, reply) => {
    const { taskId } = request.params as any;
    const raw = await redis.get(driverActionKey(taskId));
    if (!raw) {
        return reply.code(404).send({ taskId, status: 'NOT_FOUND' });
    }
    return JSON.parse(raw);
});

// Fleet cookies — write/read session cookies for fleet.yandex.ru
// POST /api/fleet-cookies   { cookies: [...PlaywrightCookie] }
// GET  /api/fleet-cookies   → { count, savedAt }
import fs from 'fs';
const FLEET_COOKIES_PATH = process.env.FLEET_COOKIES_PATH || '/app/data/fleet_cookies.json';

fastify.post('/api/fleet-cookies', async (request, reply) => {
    const { cookies } = request.body as any;
    if (!Array.isArray(cookies) || cookies.length === 0) {
        return reply.code(400).send({ error: 'cookies array required' });
    }
    const payload = { cookies, savedAt: new Date().toISOString() };
    fs.writeFileSync(FLEET_COOKIES_PATH, JSON.stringify(payload, null, 2));
    console.log(`[fleet-cookies] saved ${cookies.length} cookies to ${FLEET_COOKIES_PATH}`);
    return reply.send({ ok: true, count: cookies.length, savedAt: payload.savedAt });
});

fastify.get('/api/fleet-cookies', async (_request, reply) => {
    if (!fs.existsSync(FLEET_COOKIES_PATH)) {
        return reply.code(404).send({ ok: false, error: 'no cookies saved yet' });
    }
    const data = JSON.parse(fs.readFileSync(FLEET_COOKIES_PATH, 'utf-8'));
    return reply.send({ ok: true, count: data.cookies?.length ?? 0, savedAt: data.savedAt });
});

// Health & Metrics
fastify.get('/health', async () => {
    try {
        await prisma.$queryRaw`SELECT 1`; // Test DB connection
        const activeAccountsCount = await prisma.account.count({
            where: { state: 'ACTIVE', storageStateEncrypted: { not: null }, storageStateVerifiedAt: { not: null }, verifiedParkIds: { not: null } },
        });
        const queueDepth = await checksQueue.getJobCounts('wait', 'delayed');

        return {
            status: 'ok',
            db: 'connected',
            activeAccounts: activeAccountsCount,
            queueDepth: (queueDepth.wait || 0) + (queueDepth.delayed || 0)
        };
    } catch (e: any) {
        return { status: 'error', db: e.message };
    }
});

fastify.get('/metrics', async (request, reply) => {
    await updateMetrics();
    reply.header('Content-Type', register.contentType);
    return register.metrics();
});


// Start API Server
export const start = async () => {
    try {
        await fastify.register(cors);
        const port = process.env.PORT ? parseInt(process.env.PORT) : 3003;
        await updateMetrics();
        await fastify.listen({ port, host: '0.0.0.0' });
        console.log(`🚀 Scraper API is running on http://localhost:${port}`);
    } catch (err) {
        fastify.log.error(err);
        process.exit(1);
    }
};

// Only auto-start if not required as a module (e.g. by Jest)
if (process.env.NODE_ENV !== 'test') {
    start();
}

export { fastify };
