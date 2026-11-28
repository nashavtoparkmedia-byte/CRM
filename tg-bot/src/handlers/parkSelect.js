const { Scenes, Markup } = require('telegraf');
const https = require('https');
const http = require('http');
const logger = require('../utils/logger');
const { getRequiredBotCrmSecret } = require('../security/botCrmSecret');
const { exactTelegramActionBinding } = require('../services/exactTelegramActionBinding');

function normalizeParkName(value) {
    return String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase('ru-RU');
}

function resolveSelectedPark(parks, text) {
    const exact = parks.find((park) => park.name === text);
    if (exact) return exact;
    const normalizedText = normalizeParkName(text);
    if (!normalizedText) return null;
    const matches = parks.filter((park) => normalizeParkName(park.name) === normalizedText);
    return matches.length === 1 ? matches[0] : null;
}

const CRM_URL = () => {
    if (process.env.BOT_ACTIONS_URL) return process.env.BOT_ACTIONS_URL;
    const fwd = process.env.CRM_WEBHOOK_URL;
    if (fwd) {
        try {
            const u = new URL(fwd);
            return `${u.protocol}//${u.host}/api/webhooks/bot`;
        } catch { /* fall through */ }
    }
    return 'http://localhost:3002/api/webhooks/bot';
};
function postJSON(url, body) {
    return new Promise((resolve) => {
        const parsed = new URL(url);
        const data = JSON.stringify(body);
        const options = {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data),
                'x-bot-signature': getRequiredBotCrmSecret()
            }
        };
        const lib = parsed.protocol === 'https:' ? https : http;
        const req = lib.request(options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data: JSON.parse(body) });
                } catch {
                    resolve({ ok: false, data: {} });
                }
            });
        });
        req.setTimeout(10000, () => { req.destroy(); resolve({ ok: false, data: {} }); });
        req.on('error', () => resolve({ ok: false, data: {} }));
        req.write(data);
        req.end();
    });
}

const parkSelectScene = new Scenes.WizardScene('parkSelect',

    // Step 0: fetch parks and show list
    async (ctx) => {
        const telegramId = String(ctx.from.id);
        const { ok, data } = await postJSON(CRM_URL(), { action: 'list_parks', payload: {} });
        if (!ok || !data.parks?.length) {
            await ctx.reply('❌ Не удалось загрузить список парков. Попробуйте позже.');
            const startHandler = require('./start');
            await startHandler.showMainMenu(ctx);
            return ctx.scene.leave();
        }

        ctx.wizard.state.parks = data.parks;

        const buttons = data.parks.map(p => [p.name]);
        buttons.push(['🔙 Меню']);

        await ctx.reply(
            '🏢 *Выберите активный парк*\n\nИнформация о заказе будет показываться из выбранного парка.',
            {
                parse_mode: 'Markdown',
                ...Markup.keyboard(buttons).resize()
            }
        );
        return ctx.wizard.next();
    },

    // Step 1: handle selection
    async (ctx) => {
        const text = ctx.message?.text;
        const startHandler = require('./start');

        if (!text || text === '🔙 Меню') {
            await startHandler.showMainMenu(ctx);
            return ctx.scene.leave();
        }

        const parks = ctx.wizard.state.parks || [];
        const selected = resolveSelectedPark(parks, text);

        if (!selected) {
            await ctx.reply('Нажмите кнопку с названием парка.');
            return;
        }

        const telegramId = String(ctx.from.id);
        const { ok, data } = await postJSON(CRM_URL(), {
            action: 'set_active_park',
            payload: {
                telegramId,
                parkId: selected.parkId,
                ...exactTelegramActionBinding(ctx),
            }
        });

        if (data?.error === 'NOT_IN_PARK') {
            await ctx.reply(
                `❌ У вас нет профиля в парке *${data.parkName || selected.name}*.\n\nВыберите другой парк или обратитесь к менеджеру.`,
                { parse_mode: 'Markdown' }
            );
            // Stay in scene so driver can pick another park
            return;
        } else if (!ok) {
            await ctx.reply('❌ Не удалось сохранить выбор. Попробуйте позже.');
        } else {
            await ctx.reply(`✅ Активный парк: *${data.parkName || selected.name}*`, { parse_mode: 'Markdown' });
            logger.info(`[ParkSelect] TG ${telegramId} → park ${selected.parkId}`);
        }

        await startHandler.showMainMenu(ctx);
        return ctx.scene.leave();
    }
);

module.exports = parkSelectScene;
module.exports.normalizeParkName = normalizeParkName;
module.exports.resolveSelectedPark = resolveSelectedPark;
