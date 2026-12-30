import test from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from './five.mjs'
import { command, receipts, snapshot } from './five-cli.mjs'

test('exact chat, unchanged interruption, shared seats and receipt completion', t => {
  const pool = new Pool(':memory:')
  const db = receipts(':memory:')
  t.after(() => { pool.close(); db.close() })
  const agents = Array.from('abcdefgh', (orcaSessionId, i) =>
    ({ orcaSessionId, kind: 'chat', state: i < 4 ? 'working' : 'done', updatedAt: 121 }))
  const sent = []
  let status = 'unproven'
  const run = (...args) => command(pool, db, args, (op, target) => {
    if (op === 'list') return { agents, truncated: false }
    if (op === 'wait') return { status, requestId: target }
    assert.equal(op, 'send')
    sent.push(target)
    return { requestId: 'receipt' + sent.length }
  })
  assert.throws(() => run('interruption', 'a', '121'))
  assert.throws(() => run('interruption', 'e', '120'))
  assert.equal(run('reserve', 'child', 'a'), true)
  assert.equal(run('reserve', 'grandchild', 'child'), false)
  for (const id of 'efg') run('interruption', id, '121')
  agents[4].updatedAt++
  assert.deepEqual(run('tick'), [])
  run('release', 'child')
  assert.deepEqual(run('tick'), ['f'])
  assert.deepEqual(run('tick'), [])
  status = 'done'
  assert.deepEqual(run('tick'), ['g'])
  assert.deepEqual(sent, ['orca_session_id:f', 'orca_session_id:g'])
  assert.equal(run('interruption', 'f', '121'), false)
})

test('incomplete inventory blocks launches', () => {
  for (const reply of [{truncated: true, agents: []}, {truncated: false, agents: [{}]}])
    assert.throws(() => snapshot(() => reply))
})
