import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { Pool } from './five.mjs'

function database(t) {
  mkdirSync('./.scratch', { recursive: true })
  const dir = mkdtempSync('./.scratch/five-')
  t.after(() => rmSync(dir, { recursive: true }))
  return dir + '/pool.db'
}

test('parent, nested children and external sessions share seven slots', () => {
  const pool = new Pool(':memory:')
  assert.ok(pool.reserve('a'))
  assert.ok(pool.reserve('b', 'a'))
  assert.ok(pool.reserve('c', 'b'))
  assert.ok(pool.reserve('d1'))
  assert.ok(pool.reserve('d2'))
  assert.ok(!pool.reserve('c'))
  assert.ok(!pool.reserve('d', 'b', ['a', 'x', 'y']))
  pool.enqueue('f', '1')
  pool.enqueue('g', '2')
  assert.equal(pool.claim(['x','y']), null)
  pool.release('a')
  assert.equal(pool.claim(['x','y'], (id, event) => event === '2'), 'g')
  assert.equal(pool.claim(['f']), null)
  assert.deepEqual(pool.status().queued, [])
  pool.close()
})

test('interruption replay after restart cannot free a new lease', t => {
  const db = database(t)
  let pool = new Pool(db)
  pool.reserve('a')
  pool.enqueue('a', 'first')
  pool.enqueue('b', 'first')
  assert.equal(pool.claim([]), 'a')
  pool.close()
  pool = new Pool(db)
  assert.equal(pool.enqueue('a', 'first'), false)
  assert.equal(pool.reserve('a'), false)
  assert.throws(() => pool.claim(null))
  assert.equal(pool.claim([]), 'b')
  assert.equal(pool.claim([]), null)
  pool.close()
})

test('independent SQLite connections race for seven slots', async t => {
  const db = database(t)
  const source = `
    import { workerData } from 'node:worker_threads'
    import { Pool } from '${new URL('./five.mjs', import.meta.url).href}'
    const pool = new Pool(workerData.db)
    pool.reserve(String(workerData.i))
    pool.close()
  `
  await Promise.all(Array.from({ length: 10 }, (_, i) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(source)), {
      workerData: { db, i }
    })
    worker.once('error', reject)
    worker.once('exit', code => code ? reject(new Error(String(code))) : resolve())
  })))
  const pool = new Pool(db)
  assert.equal(pool.status().active.length, 7)
  pool.close()
})
