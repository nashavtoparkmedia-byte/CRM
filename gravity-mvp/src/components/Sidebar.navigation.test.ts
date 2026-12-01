import { describe, expect, it } from 'vitest';
import { navigationItemIsActive } from './Sidebar';

const query = (view: string | null) => ({
    get: (name: string) => name === 'view' ? view : null,
});

describe('cash navigation active item selection', () => {
    const items = ['/compensation', '/compensation/referrals', '/compensation?view=budget'];

    it('selects only referrals on the referral route', () => {
        expect(navigationItemIsActive(items[0], '/compensation/referrals', query(null), items)).toBe(false);
        expect(navigationItemIsActive(items[1], '/compensation/referrals', query(null), items)).toBe(true);
        expect(navigationItemIsActive(items[2], '/compensation/referrals', query(null), items)).toBe(false);
    });

    it('selects only budget on the budget view', () => {
        expect(navigationItemIsActive(items[0], '/compensation', query('budget'), items)).toBe(false);
        expect(navigationItemIsActive(items[1], '/compensation', query('budget'), items)).toBe(false);
        expect(navigationItemIsActive(items[2], '/compensation', query('budget'), items)).toBe(true);
    });
});
