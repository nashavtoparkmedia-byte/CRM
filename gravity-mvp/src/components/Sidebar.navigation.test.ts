import { describe, expect, it } from 'vitest'

import { navigationItemIsActive } from './Sidebar'

describe('Sidebar navigation matching', () => {
  it('selects the Budget view instead of the unqualified compensation entry', () => {
    const searchParams = new URLSearchParams('view=budget')
    expect(navigationItemIsActive('/compensation?view=budget', '/compensation', searchParams)).toBe(true)
    expect(navigationItemIsActive('/compensation', '/compensation', searchParams)).toBe(false)
  })

  it('keeps ordinary compensation routes active without view state', () => {
    const searchParams = new URLSearchParams()
    expect(navigationItemIsActive('/compensation', '/compensation', searchParams)).toBe(true)
    expect(navigationItemIsActive('/compensation?view=budget', '/compensation', searchParams)).toBe(false)
  })
})
