import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync, readdirSync} from 'node:fs'
import {join} from 'node:path'
import {coverage,expectedGroups} from './five-pool.mjs'

test('new, refreshed, untrusted and removed homes are reflected without a restart',t=>{
  mkdirSync('.scratch',{recursive:true})
  const base = mkdtempSync(join(process.cwd(),'.scratch','p-'))
  function clean(path) {
    for (const d of readdirSync(path,{withFileTypes:true})) {
      const child=join(path,d.name)
      if (d.isDirectory() && !d.isSymbolicLink()) clean(child)
      else unlinkSync(child)
    }
    rmdirSync(path)
  }
  t.after(()=>clean(base))
  const source=join(base,'default'), root=join(base,'accounts'), db=join(base,'pool.db')
  const check=()=>coverage(db,source,root)
  function install(home, enabled=true) {
    mkdirSync(home,{recursive:true})
    const path=join(home,'hooks.json'), hooks=expectedGroups(db)
    writeFileSync(path,JSON.stringify({hooks}))
    writeFileSync(join(home,'config.toml'),Object.keys(hooks).map(event=>{
      const label=event.replace(/([A-Z])/g,'_$1').slice(1).toLowerCase()
      return "[hooks.state.'"+path+":"+label+":0:0']\nenabled = "+enabled+'\ntrusted_hash = "sha256:'+'a'.repeat(64)+'"\n'
    }).join(''))
  }
  install(source)
  install(join(root,'a','home'))
  assert.equal(check().ready,true)
  assert.equal(coverage(db+'-different',source,root).ready,false)
  const other=join(root,'b','home')
  install(other,false)
  assert.equal(check().ready,false)
  install(other)
  assert.equal(check().covered,2)
  clean(join(root,'a'))
  assert.equal(check().accounts,1)
  assert.equal(check().ready,true)
  install(source,false)
  assert.equal(check().ready,false)
})

import { Pool } from './five.mjs'
import { command, receipts } from './five-cli.mjs'

test('coverage change after claim prevents delivery',t=>{
  const pool=new Pool(':memory:'), db=receipts(':memory:')
  t.after(()=>{pool.close(); db.close()})
  pool.enqueue('a','a/1')
  let checks=0
  assert.throws(()=>command(pool,db,['tick'],op=>{
    assert.equal(op,'list')
    return {truncated:false,agents:[{orcaSessionId:'a',state:'done',kind:'chat',updatedAt:1}]}
  },null,()=>++checks===1),/coverage changed/)
})

import {runtimeCovered} from './five-pool.mjs'
test('local readiness follows selected and running accounts across switches',()=>{
  const root=join('managed','pool')
  const ids=['one','two','three','four','five','unused']
  const homes=ids.map(name=>({name,isSymbolicLink:()=>false}))
  const verified=new Set(ids.slice(0,5))
  const pool={activeAccountId:'one',activeAccountIdsByRuntime:{host:'one'},
    accounts:ids.map(id=>({id,managedHomeRuntime:'host'}))}
  const line=id=>join(root,id,'home')+String.fromCharCode(92)+'config'
  const check=(...lines)=>runtimeCovered(root,homes,verified,{pool,lines})
  assert.equal(check(line('one'),line('two')),true)
  assert.equal(check(line('unused')),false)
  assert.equal(check('unknown'),false)
  assert.equal(check(),false)
  assert.equal(check(line('one')+line('unused')),false)
  pool.activeAccountId=pool.activeAccountIdsByRuntime.host='unused'
  assert.equal(check(line('one')),false)
  verified.add('unused')
  assert.equal(check(line('unused')),true)
  pool.accounts.pop()
  assert.equal(check(line('unused')),false)
})
