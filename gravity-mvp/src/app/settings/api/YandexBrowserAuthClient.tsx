"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Button } from "@/infrastructure/ui/button";
import { KeyRound, MonitorUp, RefreshCw, ShieldCheck, X } from "lucide-react";

type AuthStatus = {
    state: string;
    name: string;
    startedAt: string | null;
    error: string | null;
    storageStateVerifiedAt: string | null;
    verifiedParkIds: string[];
    expectedParkIds: string[];
};

const LABELS: Record<string, string> = {
    NEED_REAUTH: "Требуется авторизация",
    RUNNING: "Ожидается вход в Яндекс",
    VERIFYING: "Проверяем доступ к паркам",
    ACTIVE: "Авторизация активна",
    CAPTCHA: "Требуется подтверждение",
    FAILED: "Проверка не пройдена",
    CANCELLED: "Авторизация отменена",
};

async function call(action: string, init?: RequestInit): Promise<Response> {
    return fetch(`/api/settings/yfs-auth/${action}`, { ...init, cache: "no-store" });
}

export default function YandexBrowserAuthClient() {
    const [status, setStatus] = useState<AuthStatus | null>(null);
    const [image, setImage] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const relayRef = useRef<HTMLDivElement>(null);

    const refresh = async () => {
        const response = await call("status");
        if (response.ok) setStatus(await response.json());
    };

    useEffect(() => { void refresh(); }, []);

    useEffect(() => {
        if (status?.state !== "RUNNING" && status?.state !== "VERIFYING") {
            setImage(null);
            return;
        }
        const statusTimer = window.setInterval(() => void refresh(), 1000);
        return () => { window.clearInterval(statusTimer); };
    }, [status?.state]);

    useEffect(() => {
        if (status?.state !== "RUNNING") {
            setImage(null);
            return;
        }
        let cancelled = false;
        const poll = async () => {
            const response = await call("screenshot");
            if (!cancelled && response.ok) {
                const payload = await response.json();
                setImage(`data:${payload.mimeType};base64,${payload.image}`);
            } else if (!cancelled) {
                setImage(null);
                void refresh();
            }
        };
        void poll();
        const timer = window.setInterval(() => void poll(), 1000);
        relayRef.current?.focus();
        return () => { cancelled = true; window.clearInterval(timer); };
    }, [status?.state]);

    const start = async () => {
        setBusy(true);
        try {
            await call("start", { method: "POST" });
            await refresh();
            window.setTimeout(() => relayRef.current?.focus(), 100);
        } finally { setBusy(false); }
    };

    const finish = async () => {
        setBusy(true);
        try { await call("finish", { method: "POST" }); await refresh(); }
        finally { setBusy(false); }
    };

    const cancel = async () => {
        setBusy(true);
        try { await call("cancel", { method: "POST" }); await refresh(); }
        finally { setBusy(false); }
    };

    const onKeyDown = async (event: KeyboardEvent<HTMLDivElement>) => {
        if (status?.state !== "RUNNING" || event.ctrlKey || event.altKey || event.metaKey) return;
        event.preventDefault();
        const body = event.key.length === 1
            ? { kind: "text", text: event.key }
            : { kind: "key", key: event.key };
        await call("input", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    };

    const onClick = async (event: MouseEvent<HTMLImageElement>) => {
        if (status?.state !== "RUNNING") return;
        const rect = event.currentTarget.getBoundingClientRect();
        const scaleX = 1280 / rect.width;
        const scaleY = 800 / rect.height;
        await call("input", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "click", x: (event.clientX - rect.left) * scaleX, y: (event.clientY - rect.top) * scaleY }),
        });
    };

    if (!status) return <div className="rounded-2xl border bg-card p-6 text-sm text-muted-foreground">Проверяем Yandex Fleet…</div>;
    const isRunning = status.state === "RUNNING";
    const isVerifying = status.state === "VERIFYING";
    const active = status.state === "ACTIVE";

    return (
        <section className="rounded-2xl border bg-card p-6 shadow-sm">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h2 className="flex items-center gap-2 text-xl font-semibold"><KeyRound size={20} /> Авторизация в Яндекс Про</h2>
                    <p className="mt-1 text-sm text-muted-foreground">Ввод выполняется на настоящей странице Яндекса. CRM не хранит логин, пароль или cookies.</p>
                </div>
                <span className={`rounded-full px-3 py-1 text-xs font-medium ${active ? "bg-green-100 text-green-700" : "bg-amber-100 text-amber-800"}`}>
                    {LABELS[status.state] || status.state}
                </span>
            </div>

            <div className="mt-5 grid gap-2 text-sm sm:grid-cols-2">
                <div>Аккаунт: <span className="font-medium">{status.name}</span></div>
                <div>Проверено: <span className="font-medium">{status.storageStateVerifiedAt ? new Date(status.storageStateVerifiedAt).toLocaleString("ru-RU") : "нет"}</span></div>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
                {status.expectedParkIds.map((parkId) => {
                    const ok = status.verifiedParkIds.includes(parkId);
                    return <span key={parkId} className={`rounded-full px-2.5 py-1 text-xs ${ok ? "bg-green-100 text-green-700" : "bg-muted text-muted-foreground"}`}>{ok ? "✓" : "○"} {parkId}</span>;
                })}
            </div>
            {status.error && <p className="mt-3 text-sm text-red-600">{status.error}</p>}

            {!isRunning && !isVerifying && (
                <Button className="mt-5" onClick={start} disabled={busy}>
                    <MonitorUp size={16} className="mr-2" /> {active ? "Повторить авторизацию" : "Авторизоваться в Яндексе"}
                </Button>
            )}
            {isVerifying && <div className="mt-5 flex items-center gap-2 text-sm text-muted-foreground"><RefreshCw size={16} className="animate-spin" /> Завершаем enrollment и проверяем шесть парков…</div>}

            {isRunning && (
                <div className="mt-5 space-y-3">
                    <div ref={relayRef} tabIndex={0} onKeyDown={onKeyDown} className="overflow-hidden rounded-xl border bg-black outline-none focus:ring-2 focus:ring-primary">
                        {image ? <>
                            {/* A data URI is intentional: this is an ephemeral relay frame, not a remote asset. */}
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={image} alt="Страница авторизации Яндекса" onClick={onClick} className="block w-full cursor-crosshair" />
                        </> : <div className="flex h-64 items-center justify-center text-sm text-white">Загружаем страницу Яндекса…</div>}
                    </div>
                    <p className="text-xs text-muted-foreground">Кликните по окну, затем вводите данные с клавиатуры. Пароль не проходит через форму CRM и не записывается в журнал.</p>
                    <div className="flex flex-wrap gap-2">
                        <Button onClick={finish} disabled={busy}><ShieldCheck size={16} className="mr-2" /> Я вошёл — проверить доступ</Button>
                        <Button variant="outline" onClick={cancel} disabled={busy}><X size={16} className="mr-2" /> Отменить</Button>
                    </div>
                </div>
            )}
        </section>
    );
}
