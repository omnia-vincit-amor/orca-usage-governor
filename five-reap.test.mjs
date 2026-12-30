import {test} from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, unlinkSync, rmdirSync } from 'node:fs'
import { reap } from './five-reap.mjs'

function fixture(t) {
  mkdirSync('.scratch',{recursive:true})
  const dir=mkdtempSync('.scratch/reap-')
  const pool=dir+'/pool.db', journal=dir+'/journal.db'
  const p=new DatabaseSync(pool), j=new DatabaseSync(journal)
  t.after(()=>{ p.close(); j.close(); unlinkSync(pool); unlinkSync(journal); rmdirSync(dir) })
  p.exec(`
    CREATE TABLE seats(id PRIMARY KEY,parent);
    CREATE TABLE hook_turns(seat PRIMARY KEY,turn);
    CREATE TABLE hook_ended(seat,turn,PRIMARY KEY(seat,turn));
    INSERT INTO seats VALUES ('child:r:c','r'),('another',NULL);
    INSERT INTO hook_turns VALUES ('child:r:c','old')`)
  j.exec(`
    CREATE TABLE journal_chat_state(session_id,epoch,last_activity_at);
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_items(session_id,epoch,producer_agent_id,sequence,sequence_index,kind,
      turn_item_id,codex_turn_id,lifecycle_state,live_work,unverified_end,hidden,root,payload_json);
    INSERT INTO journal_chat_state VALUES ('r',1,123);
    INSERT INTO agent_session_records VALUES ('r','{"lastTurn":{"state":"settled"}}')`)
  function error(fields={}) {
    const head=JSON.stringify({threadId:'c',turnId:'old',willRetry:false,...fields})
    const frame={kind:'notification:error',payload:{head,truncated:false}}
    j.exec('DELETE FROM journal_items')
    j.prepare("INSERT INTO journal_items VALUES ('r',1,'c',1,0,'status',NULL,NULL,NULL,0,0,0,0,?)")
      .run(JSON.stringify({body:{failure:{kind:'usageLimitReached'},providerFrame:frame}}))
  }
  error()
  const snap={busy:[],eligible:new Map([['r','123']])}
  return {p,j,error,run:(apply=true,opts={})=>reap(pool,journal,{...snap,...opts},{apply})}
}

test('dry run preserves seats and apply retires only the failed turn once',t=>{
  const {p,run}=fixture(t)
  assert.deepEqual(run(false),{checked:1,proven:1,released:0})
  assert.equal(run().released,1)
  assert.equal(run().released,0)
  assert.equal(p.prepare('SELECT id FROM seats').get().id,'another')
  assert.equal(p.prepare('SELECT turn FROM hook_ended').get().turn,'old')
})

test('reject unknown, live, stale, retrying or mismatched evidence',t=>{
  const {p,j,run,error}=fixture(t)
  for(const opts of [{busy:['r']},{eligible:new Map()},{eligible:new Map([['r','124']])}])
    assert.equal(run(true,opts).released,0)
  for(const frame of [{threadId:'other'},{turnId:'new'},{willRetry:true},{willRetry:null}]) {
    error(frame)
    assert.equal(run().released,0)
  }
  for(const patch of ['epoch=2','live_work=1','unverified_end=1','hidden=1']) {
    error()
    j.exec('UPDATE journal_items SET '+patch)
    assert.equal(run().released,0)
  }
  error()
  p.exec("UPDATE hook_turns SET turn='new'")
  assert.equal(run().released,0)
})

test('later activity needs independent child stop evidence',t=>{
  const {p,j,run}=fixture(t)
  j.exec("INSERT INTO journal_items VALUES ('r',1,'c',2,0,'message','group','new','completed',0,0,0,0,NULL)")
  assert.equal(run().released,0)
  p.exec("INSERT INTO hook_ended VALUES ('child:r:c','new')")
  assert.equal(run().released,1)
})
