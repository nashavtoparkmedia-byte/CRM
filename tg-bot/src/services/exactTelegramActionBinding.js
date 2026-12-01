'use strict';

/**
 * Bind a driver action to the bot account that received the Telegram update
 * and to this bot process' configured CRM connection. Empty values are kept
 * empty so the CRM authority boundary can fail closed.
 */
function exactTelegramActionBinding(ctx, environment = process.env) {
    const providerUpdateId = String(ctx?.update?.update_id || '').trim();
    const providerMessageId = String(
        ctx?.message?.message_id || ctx?.callbackQuery?.message?.message_id || '',
    ).trim();
    const callbackQueryId = String(ctx?.callbackQuery?.id || '').trim();
    return {
        providerAccountId: String(
            ctx?.botInfo?.id || '',
        ).trim(),
        connectionId: String(
            environment.CRM_TELEGRAM_CONNECTION_ID || environment.TELEGRAM_CONNECTION_ID || '',
        ).trim(),
        // The CRM ingress persists this exact provider event before handlers
        // run.  Action calls carry only its opaque identity, allowing CRM to
        // bind the requested Driver to the event it just accepted rather than
        // trusting a caller-selected Telegram id.
        providerUpdateId,
        providerEventId: providerUpdateId ? `update:${providerUpdateId}` : '',
        providerMessageId,
        callbackQueryId,
    };
}

module.exports = { exactTelegramActionBinding };
