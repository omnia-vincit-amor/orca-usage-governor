import test from 'node:test'
import assert from 'node:assert/strict'
import { Pool } from './five.mjs'
import { command, receipts, snapshot } from './five-cli.mjs'

test('exact chat, unchanged interruption, shared seats and receipt completion', t => {
  const pool = new Pool(':memory:')
  const db = receipts(':memory:')
  t.after(() => { pool.close(); db.close() })
  const agents = Array.from('abcdxyefgh', (orcaSessionId, i) =>
    ({ orcaSessionId, kind: 'chat', state: i < 6 ? 'working' : 'done', updatedAt: 121 }))
  const sent = []
  let status = 'unproven'
  const run = (...args) => command(pool, db, args, (op, target) => {
    if (op === 'list') return { agents, truncated: false }
    if (op === 'wait') return { status, requestId: target }
    assert.equal(op, 'send')
    sent.push(target)
    return { status:'accepted', receipt:{ orcaSessionId: target, requestId:'receipt'+sent.length } }
  })
  assert.throws(() => run('interruption', 'a', '121'))
  assert.throws(() => run('interruption', 'e', '120'))
  assert.equal(run('reserve', 'child', 'a'), true)
  assert.equal(run('reserve', 'grandchild', 'child'), false)
  for (const id of 'efg') run('interruption', id, '121')
  agents[6].updatedAt++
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

import { hook } from './five-hooks.mjs'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

for (const mode of ['accept','cancel','lost']) test('queued eighth task '+mode, t => {
  mkdirSync('.scratch',{recursive:true})
  const dir = mkdtempSync('.scratch/transport-')
  const path = join(dir,'pool.db')
  const pool = new Pool(path)
  const db = receipts(':memory:')
  t.after(() => { pool.close(); db.close(); rmSync(dir,{recursive:true}) })
  const agents = ['eight','resume'].map(orcaSessionId=>({orcaSessionId,kind:'chat',state:'done',updatedAt:10}))
  const sent = []
  const run = (...args)=>command(pool,db,args,(op,target,text)=>{
    if (op === 'list') return {agents,truncated:false}
    if (op === 'wait') return {status:'timed_out'}
    assert.equal(op,'send')
    sent.push([target,text])
    if (mode === 'lost') throw Error('lost reply')
    return {status:'accepted',receipt:{orcaSessionId:target,requestId:'req'}}
  })
  for (const id of 'abcdefg') pool.reserve(id)
  pool.pulse()
  let seq
  const prompt = '--now\nexact text'
  assert.equal(hook(path,'eight',{hook_event_name:'UserPromptSubmit',turn_id:'t8',prompt},()=>[],n=>{seq=n}),false)
  assert.ok(seq)
  assert.ok(!JSON.stringify(run('status')).includes('exact text'))
  if (mode === 'accept') run('interruption','resume','10')
  assert.deepEqual(run('tick'),[])
  if (mode === 'cancel') assert.equal(run('cancel',String(seq)),true)
  pool.release('a')
  if (mode === 'lost') assert.throws(()=>run('tick'), /unconfirmed/)
  else run('tick')
  run('tick')
  assert.deepEqual(sent,mode==='cancel'?[]:[['orca_session_id:eight',prompt]])
})
