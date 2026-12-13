import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { availableSymbols } from '../server/provider.mjs'
import { Book } from '../server/book.mjs'
import { closuresFor, isOpen } from '../server/market.mjs'

const M = 60_000

test('a client that continues from the history cursor misses nothing', () => {
  const book = new Book(1)
  book.confirm([[0, 1, 1, 1, 1, null]], false)
  for (let i = 0; i < 5; i++) book.quote(M, 10 + i)
  const { epoch, seq } = book.cursor()
  // All five quotes belong to a minute that history does not contain yet.
  assert.deepEqual(book.since(epoch, seq)!.map((e: { price: number }) => e.price), [10, 11, 12, 13, 14])
  book.confirm([[M, 10, 14, 10, 14, null]])
  assert.deepEqual(book.since(epoch, 5)!.map((e: { type: string }) => e.type), ['bars'])
})

test('a gap longer than the log, or a restarted relay, asks for a fresh start', () => {
  const book = new Book(7, 100)
  for (let i = 0; i < 400; i++) book.quote(M, i)
  assert.equal(book.since(7, 10), null)
  assert.equal(book.since(6, 400), null)
  assert.equal(book.since(7, 9999), null)
  assert.equal(book.since(7, 399)!.length, 1)
})

test('unchanged bars are not announced again', () => {
  const book = new Book(1)
  assert.equal(book.confirm([[0, 1, 2, 1, 2, null]]), 1)
  assert.equal(book.confirm([[0, 1, 2, 1, 2, null]]), 0)
  assert.equal(book.confirm([[0, 1, 3, 1, 2, null]]), 1)
  assert.equal(book.seq, 2)
})

test('market hours follow New York through clock changes, weekends and holidays', () => {
  assert.equal(isOpen('BTC/USD', Date.UTC(2026, 11, 13, 3)), true)
  assert.equal(isOpen('AAPL', Date.UTC(2026, 11, 13, 16)), false, 'Sunday')
  assert.equal(isOpen('AAPL', Date.UTC(2026, 11, 14, 14, 30)), true, 'winter opening is 14:30 UTC')
  assert.equal(isOpen('AAPL', Date.UTC(2026, 11, 14, 14, 29)), false)
  assert.equal(isOpen('AAPL', Date.UTC(2026, 9, 14, 13, 30)), true, 'summer opening is 13:30 UTC')
  assert.equal(isOpen('AAPL', Date.UTC(2026, 10, 26, 16)), false, 'Thanksgiving')
  const [weekend] = closuresFor('AAPL', Date.UTC(2026, 11, 12), Date.UTC(2026, 11, 13))
  assert.deepEqual(weekend, { start: Date.UTC(2026, 11, 11, 21), end: Date.UTC(2026, 11, 14, 14, 30) })
})

test('the cases shared with Flutter still describe this code', () => {
  const read = (): string => ['core', 'scenes', 'session'].map((f) => readFileSync(new URL(`../fixtures/${f}.json`, import.meta.url), 'utf8')).join()
  const before = read()
  execFileSync(process.execPath, ['scripts/fixtures.mjs'], { cwd: new URL('..', import.meta.url) })
  assert.equal(read() === before, true, 'fixtures changed, review them and run the Flutter tests')
})

test('a refused symbol never inherits another symbol’s live status', () => {
  const symbols = ['BTC/USD', 'AAPL', 'ETH/USD']
  const live = availableSymbols(symbols, { status: 'warning', success: [{ symbol: 'BTC/USD' }], fails: [{ symbol: 'AAPL' }] })
  assert.deepEqual([...live], ['BTC/USD'])
  assert.equal(availableSymbols(symbols, { status: 'error' }).size, 0)
  assert.equal(availableSymbols(symbols, { status: 'ok' }).size, 3)
})
