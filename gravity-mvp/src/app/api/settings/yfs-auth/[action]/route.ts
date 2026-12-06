import { NextResponse } from 'next/server'
import { requireIntegrationAdminAccess } from '@/modules/identity-access/public/v1'

export const dynamic = 'force-dynamic'

const YFS_URL = (process.env.YANDEX_FLEET_SCRAPER_URL || 'http://yandex-fleet-scraper-api:3003').replace(/\/$/u, '')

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
    const path = upstreamPath(params.action)
    if (!path) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const method = request.method === 'GET' ? 'GET' : 'POST'
    const body = method === 'POST' ? await request.text() : undefined
    try {
        const upstream = await fetch(`${YFS_URL}${path}`, {
            method,
            headers: body ? { 'content-type': 'application/json' } : undefined,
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
