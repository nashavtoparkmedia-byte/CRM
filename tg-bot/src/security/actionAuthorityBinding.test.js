'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { exactTelegramActionBinding } = require('../services/exactTelegramActionBinding');

test('driver actions carry the receiving bot account and configured connection', () => {
    assert.deepEqual(exactTelegramActionBinding(
        { botInfo: { id: 123 }, update: { update_id: 77 }, message: { message_id: 12 } },
        { CRM_TELEGRAM_CONNECTION_ID: ' bot-connection ' },
    ), {
        providerAccountId: '123',
        connectionId: 'bot-connection',
        providerUpdateId: '77',
        providerEventId: 'update:77',
        providerMessageId: '12',
        callbackQueryId: '',
    });
});

test('driver actions keep missing live authority empty so CRM fails closed', () => {
    assert.deepEqual(exactTelegramActionBinding({}, { TELEGRAM_BOT_ACCOUNT_ID: 'configured-only' }), {
        providerAccountId: '',
        connectionId: '',
        providerUpdateId: '',
        providerEventId: '',
        providerMessageId: '',
        callbackQueryId: '',
    });
});
