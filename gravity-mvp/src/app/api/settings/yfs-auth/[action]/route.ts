import { NextResponse } from 'next/server'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { cookies } from 'next/headers'
import { getStaffSessionPrincipalV1, requireIntegrationAdminAccess } from '@/modules/identity-access/public/v1'

export const dynamic = 'force-dynamic'

const YFS_URL = (process.env.YANDEX_FLEET_SCRAPER_URL || 'http://yandex-fleet-scraper-api:3003').replace(/\/$/u, '')
const MAX_BODY_BYTES = 2048
const RELAY_SESSION_COOKIE = 'yfs_browser_auth_session'

function copyResponseBuffer(value: ArrayBuffer | Uint8Array): ArrayBuffer {
    if (value instanceof ArrayBuffer) return value.slice(0)
    const copy = new ArrayBuffer(value.byteLength)
    new Uint8Array(copy).set(value)
    return copy
}

async function readBoundedBody(request: Request): Promise<string> {
    if (!request.body) return ''
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
        while (true) {
            const next = await reader.read()
            if (next.done) break
            total += next.value.byteLength
            if (total > MAX_BODY_BYTES) {
                await reader.cancel()
                throw new Error('body_too_large')
            }
            chunks.push(next.value)
        }
    } finally {
        reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength }
    return new TextDecoder().decode(merged)
}

function upstreamPath(action: string): string | null {
    switch (action) {
        case 'status': return '/admin/browser-auth/status'
        case 'start': return '/admin/browser-auth/start'
        case 'screenshot': return '/admin/browser-auth/screenshot'
        case 'input': return '/admin/browser-auth/input'
        case 'finish': return '/admin/browser-auth/finish'
        case 'cancel': return '/admin/browser-auth/cancel'
        default: return null
    }
}

export async function GET(request: Request, context: { params: Promise<{ action: string }> }) {
    return proxy(request, await context.params)
}

export async function POST(request: Request, context: { params: Promise<{ action: string }> }) {
    return proxy(request, await context.params)
}

async function proxy(request: Request, params: { action: string }) {
    await requireIntegrationAdminAccess()
    const principal = await getStaffSessionPrincipalV1()
    if (!principal) return NextResponse.json({ error: 'Staff Session is required.' }, { status: 401 })
    const path = upstreamPath(params.action)
    if (!path) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const cookieStore = await cookies()
    let relayId = cookieStore.get(RELAY_SESSION_COOKIE)?.value || ''
    if (!/^[A-Za-z0-9_-]{16,128}$/u.test(relayId)) {
        relayId = randomUUID()
        cookieStore.set(RELAY_SESSION_COOKIE, relayId, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            path: '/',
            maxAge: 15 * 60,
        })
    }
    const startRelayId = params.action === 'start' && request.method === 'POST' ? randomUUID() : relayId

    const method = request.method === 'GET' ? 'GET' : 'POST'
    let relaySecret = ''
    try { relaySecret = readFileSync('/run/secrets/yfs_browser_auth_relay', 'utf8').trim() } catch { relaySecret = '' }
    if (!relaySecret) return NextResponse.json({ error: 'YFS browser authorization is unavailable.' }, { status: 503 })
    const contentLength = Number(request.headers.get('content-length') || 0)
    if (method === 'POST' && contentLength > MAX_BODY_BYTES) {
        return NextResponse.json({ error: 'Request is too large.' }, { status: 413 })
    }
    let body: string | undefined
    if (method === 'POST') {
        try { body = await readBoundedBody(request) }
        catch (error) {
            if (error instanceof Error && error.message === 'body_too_large') return NextResponse.json({ error: 'Request is too large.' }, { status: 413 })
            return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 })
        }
    }
    try {
        const upstream = await fetch(`${YFS_URL}${path}`, {
            method,
            headers: {
                ...(body ? { 'content-type': 'application/json' } : {}),
                'x-yfs-browser-auth-relay': relaySecret,
                'x-yfs-browser-auth-operator': principal.sid,
                'x-yfs-browser-auth-session': startRelayId,
            },
            body: body || undefined,
            cache: 'no-store',
            // A fresh YFS session may take up to 30s to open Fleet. Keep the
            // CRM proxy alive long enough to return the relay nonce; otherwise
            // the scraper can own an orphaned session the browser cannot resume.
            signal: AbortSignal.timeout(60_000),
        })
        const contentType = upstream.headers.get('content-type') || 'application/json'
        const payload = await upstream.arrayBuffer()
        let responsePayload: ArrayBuffer = copyResponseBuffer(payload)
        let effectiveRelayId: string | null = null
        if (params.action === 'start' && request.method === 'POST' && upstream.ok) {
            try {
                const parsed = JSON.parse(new TextDecoder().decode(payload)) as { started?: unknown; status?: unknown; relayId?: unknown }
                if (typeof parsed.relayId === 'string' && /^[A-Za-z0-9_-]{16,128}$/u.test(parsed.relayId)) effectiveRelayId = parsed.relayId
                // The relay nonce is an HttpOnly cookie, not browser-visible
                // response data. Keep the upstream contract minimal.
                responsePayload = copyResponseBuffer(new TextEncoder().encode(JSON.stringify({ started: parsed.started, status: parsed.status })))
            } catch { /* retain the opaque upstream response on malformed data */ }
        }
        const response = new NextResponse(responsePayload, {
            status: upstream.status,
            headers: { 'content-type': contentType, 'cache-control': 'no-store' },
        })
        if (params.action === 'start' && request.method === 'POST' && upstream.ok) {
            cookieStore.set(RELAY_SESSION_COOKIE, effectiveRelayId || startRelayId, {
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'strict',
                path: '/',
                maxAge: 15 * 60,
            })
        }
        return response
    } catch {
        return NextResponse.json({ error: 'YFS browser authorization is unavailable.' }, { status: 503 })
    }
}
