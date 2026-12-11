import { describe, it, expect } from 'vitest'
import i18n from '../i18n'
import { fmtLimit } from './LimitRowsEditor'

describe('fmtLimit plurals', () => {
  const calls = (lng: string, value: number) =>
    fmtLimit(i18n.getFixedT(lng), { metric: 'calls', value, windowType: 'period', period: 'daily' }).split(',')[0]

  it.each([
    ['it', 1, '1 chiamata'], ['it', 2, '2 chiamate'], ['en', 1, '1 call'], ['en', 5, '5 calls'],
    ['de', 1, '1 Anfrage'], ['fr', 1, '1 requête'], ['es', 1, '1 solicitud'],
    ['ru', 1, '1 запрос'], ['ru', 2, '2 запроса'], ['ru', 5, '5 запросов'], ['pl', 2, '2 żądania'],
  ])('%s %i', (lng, value, expected) => expect(calls(lng, value)).toBe(expected))
})

describe('fmtLimit windows (ROUT-1398)', () => {
  const en = i18n.getFixedT('en')

  it.each([
    ['a session says its length, not «monthly»', { metric: 'calls', windowType: 'session', sessionHours: 5, value: 10 }, '10 calls per session of 5 hours'],
    ['a session defaults to 5 hours', { metric: 'calls', windowType: 'session', value: 10 }, '10 calls per session of 5 hours'],
    ['an N-day period', { metric: 'calls', windowType: 'days', periodDays: 7, value: 10 }, '10 calls every 7 days'],
    ['provider units', { metric: 'provider_units', windowType: 'period', period: 'monthly', value: 300 }, '300 provider units, monthly'],
    ['a provider window replaces the period', { metric: 'calls', windowType: 'period', period: 'monthly', value: 100, providerWindow: 'unified-5h' }, '100 calls, 5-hour session'],
    ['a balance floor', { metric: 'cost', windowType: 'period', period: 'monthly', value: 5, providerWindow: 'balance' }, 'Prepaid balance: minimum $5.00'],
  ] as const)('%s', (_, limit, expected) => {
    expect(fmtLimit(en, limit)).toBe(expected)
  })
})
