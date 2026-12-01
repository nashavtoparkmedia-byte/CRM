import { describe, expect, it } from 'vitest'

import { DOMAINS } from './navigation-domains'

describe('cash navigation contract', () => {
    it('exposes the existing compensation, referral, and budget surfaces together', () => {
        const domain = DOMAINS.find((item) => item.key === 'compensation')

        expect(domain?.label).toBe('Компенсации')
        expect(domain?.items?.map((item) => item.label)).toEqual([
            'Компенсация наличных',
            'Реферальная программа',
            'Бюджет',
        ])
        expect(domain?.items?.map((item) => item.href)).toEqual([
            '/compensation',
            '/compensation/referrals',
            '/compensation?view=budget',
        ])
    })
})
