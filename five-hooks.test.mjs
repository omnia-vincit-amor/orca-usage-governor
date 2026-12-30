import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { Pool } from './five.mjs'
import { hook, config } from './five-hooks.mjs'

function setup(t) {
  mkdirSync('./.scratch',{recursive:true})
  const dir = mkdtempSync('./.scratch/hooks-')
  const path = dir + '/pool.db'
  const pool = new Pool(path)
  t.after(()=>{ pool.close(); rmSync(dir,{recursive:true}) })
  const send = (hook_event_name,extra={}) =>
    hook(path,'main',{hook_event_name,turn_id:'1',...extra},()=>['main'])
  return { path,pool,send }
}

test('handoff, spawn, replay, late stop, followup and interrupt',t=>{
  const {pool,send} = setup(t)
  pool.reserve('main')
  assert.ok(send('UserPromptSubmit'))
  const spawn = { tool_name:'spawn_agent',tool_use_id:'call' }
  assert.ok(send('PreToolUse',spawn))
  assert.ok(!send('PreToolUse',spawn))
  assert.ok(send('SubagentStart',{agent_id:'a'}))
  assert.equal(pool.status().active.length,2)
  send('SubagentStop',{agent_id:'a'})
  assert.ok(send('PreToolUse',{tool_name:'followup_task',tool_use_id:'next',tool_input:{target:'a'}}))
  send('SubagentStart',{agent_id:'a',turn_id:'2'})
  send('SubagentStop',{agent_id:'a'})
  assert.equal(pool.status().active.length,2)
  send('SubagentStop',{agent_id:'a',turn_id:'2'})
  send('Interrupt')
  assert.deepEqual(pool.status(),{active:[],queued:[]})
  assert.ok(!send('UserPromptSubmit'))
})

test('concurrent hooks take only the last seat',async t=>{
  const {pool,path,send} = setup(t)
  send('UserPromptSubmit')
  for (let n=0;n<5;n++) pool.reserve('other'+n)
  const results = await Promise.all([1,2,3,4].map(n=>new Promise((resolve,reject)=>{
    const w = new Worker(`
      const {workerData:d,parentPort:p}=require('node:worker_threads')
      import(d.module).then(({hook})=>p.postMessage(hook(d.path,'main',{
        hook_event_name:'PreToolUse',turn_id:'1',tool_name:'spawn_agent',tool_use_id:String(d.n)
      },()=>[])))
    `,{eval:true,workerData:{path,n,module:new URL('./five-hooks.mjs',import.meta.url).href}})
    w.once('message',resolve); w.once('error',reject)
  })))
  assert.equal(results.filter(Boolean).length,1)
  assert.equal(pool.status().active.length,7)
  assert.throws(()=>send('SubagentStart'))
  assert.equal(config(path).hooks.Interrupt[0].hooks[0].timeout,3)
})
