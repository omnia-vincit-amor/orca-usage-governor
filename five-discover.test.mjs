import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { Pool } from './five.mjs'
import { candidates } from './five-discover.mjs'
import { command, receipts } from './five-cli.mjs'

test('only explicit matching interruption can refill; cancellation before claim vetoes it', t => {
  const db = new DatabaseSync(':memory:')
  const pool = new Pool(':memory:')
  const ledger = receipts(':memory:')
  t.after(() => { db.close(); pool.close(); ledger.close() })
  db.exec(`
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_chat_state(session_id,epoch,last_activity_at,queue_manual_stop_json,queue_latest_stop_json,queue_lost_held_json);
    CREATE TABLE journal_items(session_id,epoch,ordinal,root,turn_marker,lifecycle_state,payload_json,unverified_end,queue_failed_outcome);
  `)
  const agents = []
  for (const id of ['interruption', 'cancellation', 'failure', 'usage-limit', 'unknown', 'stale']) {
    const outcome = id === 'stale' ? 'interruption' : id
    agents.push({ kind: 'chat', orcaSessionId: id, state: 'done', updatedAt: 100 })
    db.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(id,
      JSON.stringify({ lastTurn: { state: 'settled', outcome } }))
    db.prepare('INSERT INTO journal_chat_state VALUES (?,1,?,NULL,NULL,NULL)').run(id, id === 'stale' ? 90 : 100)
    db.prepare("INSERT INTO journal_items VALUES (?,1,1,1,1,'interrupted',?,0,0)").run(id,
      JSON.stringify({ body: { outcome } }))
  }
  const call = (op, target) => {
    if (op === 'list') return { agents, truncated: false }
    assert.equal(op, 'send')
    assert.equal(target, 'orca_session_id:interruption')
    return { status: 'accepted', receipt: { requestId: 'req', orcaSessionId: 'interruption' } }
  }
  let count = 0
  const tick = () => command(pool, ledger, ['tick'], call, eligible => {
    if (++count === 2) db.exec("UPDATE journal_chat_state SET queue_manual_stop_json='{}'")
    return candidates(db, eligible)
  })
  assert.deepEqual(tick(), [])
  assert.deepEqual(pool.status().queued, ['interruption'])
  db.exec('UPDATE journal_chat_state SET queue_manual_stop_json=NULL')
  assert.deepEqual(tick(), ['interruption'])
})
