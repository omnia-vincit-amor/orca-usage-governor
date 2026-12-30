import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,rmSync } from 'node:fs'
import { Pool } from './five.mjs'
import { hook } from './five-hooks.mjs'

function fixture(t) {
  mkdirSync('.scratch',{recursive:true})
  const dir = mkdtempSync('.scratch/prompt-')
  const path = dir+'/pool.db'
  const pool = new Pool(path)
  let other
  t.after(()=>{other?.close();pool.close();rmSync(dir,{recursive:true})})
  for (let i=0;i<7;i++) pool.reserve(String(i))
  function send(chat,extra={}) {
    let seq
    const accepted = hook(path,chat,{hook_event_name:'UserPromptSubmit',turn_id:chat,prompt:'text-'+chat,...extra},()=>[],n=>{seq=n})
    return {accepted,seq}
  }
  const snap = {busy:[],eligible:new Map([['eight','1'],['nine','2']])}
  return {path,pool,send,snap,second:()=>other=new Pool(path)}
}

test('full hook queues only with heartbeat, survives restart, prioritizes FIFO over interrupted work',t=>{
  const {second,pool,send,snap} = fixture(t)
  assert.deepEqual(send('eight'),{accepted:false,seq:undefined})
  pool.pulse()
  assert.equal(send('eight',{attachments:[{}]}).seq,undefined)
  assert.deepEqual(send('eight'),{accepted:false,seq:1})
  assert.equal(send('eight').seq,undefined)
  assert.equal(send('nine').seq,2)
  assert.ok(!JSON.stringify(pool.promptStatus()).includes('text-'))
  pool.enqueue('work','event')
  const other = second()
  assert.equal(other.claimPrompt(snap),null)
  pool.release('0')
  assert.equal(pool.claim([]),null)
  assert.deepEqual(other.claimPrompt(snap),{chat:'eight',seq:1,text:'text-eight',stamp:'1'})
  assert.equal(pool.claimPrompt(snap),null)
  assert.equal(pool.cancelPrompt(1),false)
  assert.ok(pool.finishPrompt(1,true))
  assert.equal(send('eight',{turn_id:'new'}).accepted,true)
  pool.release('eight')
  assert.equal(pool.claimPrompt(snap).chat,'nine')
  pool.finishPrompt(2,false)
  assert.equal(pool.promptStatus()[1].state,'unknown')
  assert.equal(other.claimPrompt(snap),null)
})

test('changed idle revision and explicit cancellation prevent delivery',t=>{
  const {pool,send,snap} = fixture(t)
  pool.pulse()
  send('eight')
  send('nine')
  pool.observePrompts(snap)
  assert.ok(pool.cancelPrompt(2))
  pool.release('0')
  snap.eligible.set('eight','3')
  assert.equal(pool.claimPrompt(snap),null)
  assert.deepEqual(pool.promptStatus().map(x=>x.state),['stale','cancelled'])
})
