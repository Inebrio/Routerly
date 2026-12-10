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
