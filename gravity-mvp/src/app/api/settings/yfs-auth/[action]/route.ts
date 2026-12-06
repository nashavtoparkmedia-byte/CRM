import { NextResponse } from 'next/server'
import { getStaffSessionPrincipalV1, requireIntegrationAdminAccess } from '@/modules/identity-access/public/v1'

export const dynamic = 'force-dynamic'

const YFS_URL = (process.env.YANDEX_FLEET_SCRAPER_URL || 'http://yandex-fleet-scraper-api:3003').replace(/\/$/u, '')
const MAX_BODY_BYTES = 2048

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

    const method = request.method === 'GET' ? 'GET' : 'POST'
    const relaySecret = process.env.YFS_BROWSER_AUTH_RELAY_SECRET?.trim()
    if (!relaySecret) return NextResponse.json({ error: 'YFS browser authorization is unavailable.' }, { status: 503 })
    const contentLength = Number(request.headers.get('content-length') || 0)
    if (method === 'POST' && contentLength > MAX_BODY_BYTES) {
        return NextResponse.json({ error: 'Request is too large.' }, { status: 413 })
    }
    const body = method === 'POST' ? await request.text() : undefined
    if (body && new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) {
        return NextResponse.json({ error: 'Request is too large.' }, { status: 413 })
    }
    try {
        const upstream = await fetch(`${YFS_URL}${path}`, {
            method,
            headers: {
                ...(body ? { 'content-type': 'application/json' } : {}),
                'x-yfs-browser-auth-relay': relaySecret,
                'x-yfs-browser-auth-operator': principal.userId,
            },
            body: body || undefined,
            cache: 'no-store',
            signal: AbortSignal.timeout(20_000),
        })
        const contentType = upstream.headers.get('content-type') || 'application/json'
        const payload = await upstream.arrayBuffer()
        return new NextResponse(payload, {
            status: upstream.status,
            headers: { 'content-type': contentType, 'cache-control': 'no-store' },
        })
    } catch {
        return NextResponse.json({ error: 'YFS browser authorization is unavailable.' }, { status: 503 })
    }
}
