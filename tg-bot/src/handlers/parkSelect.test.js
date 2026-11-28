'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSelectedPark } = require('./parkSelect');

const parks = [
    { parkId: 'delivery', name: 'Yoko.доставка' },
    { parkId: 'yoko', name: 'Yoko' },
];

test('resolves the stored delivery name despite display-case difference', () => {
    assert.equal(resolveSelectedPark(parks, 'Yoko.Доставка')?.parkId, 'delivery');
});

test('keeps exact matching and fails closed on normalized-name ambiguity', () => {
    assert.equal(resolveSelectedPark(parks, 'Yoko')?.parkId, 'yoko');
    const ambiguous = [...parks, { parkId: 'delivery-2', name: 'YOKO.ДОСТАВКА' }];
    assert.equal(resolveSelectedPark(ambiguous, 'Yoko.Доставка'), null);
});

test('rejects empty or unrelated input', () => {
    assert.equal(resolveSelectedPark(parks, ''), null);
    assert.equal(resolveSelectedPark(parks, 'Unknown'), null);
});
