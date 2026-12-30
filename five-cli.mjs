import { SESSION_LIMIT } from './five-limit.mjs'
import { dispatchCoverage, expectedGroups } from './five-pool.mjs'
import { discover } from './five-discover.mjs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { entry, transmit } from './five-transport.mjs'
import { Pool } from './five.mjs'

function orca(...args) {
  const p = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca',
    ['agent', ...args, '--environment', 'local', '--json'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 8388608 })
  if (p.error) throw p.error
  const reply = JSON.parse(p.stdout)
  if (reply.ok !== true || !reply.result) throw Error('Orca refused ' + args[0])
  return reply.result
}

function bare(id) {
  return id?.replace(/^orca_session_id:/, '')
}

export function snapshot(call) {
  const { agents, truncated } = call('list')
  if (truncated !== false || !Array.isArray(agents)) throw Error('Incomplete agent inventory')
  const busy = []
  const eligible = new Map()
  const seen = new Set()
  for (const a of agents) {
    const id = bare(a.orcaSessionId)
    if (!id || seen.has(id)) throw Error('Missing or ambiguous session ID')
    seen.add(id)
    if (a.state !== 'done' || (a.mainAgentState && a.mainAgentState !== 'done')) {
      busy.push(id)
    } else if (a.kind === 'chat' && Number.isSafeInteger(a.updatedAt)) {
      eligible.set(id, String(a.updatedAt))
    }
  }
  return { busy, eligible }
}

function confirmed(reply, chat) {
  const r = reply?.status === 'accepted' ? reply.receipt : null
  if (bare(r?.orcaSessionId) !== chat || typeof r?.requestId !== 'string' || !r.requestId)
    throw Error('Unconfirmed send; seat held for review')
  return r.requestId
}

export function receipts(path) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS five_receipts (chat TEXT PRIMARY KEY, request TEXT NOT NULL UNIQUE)')
  return db
}


// Serialize commands across watcher instances, including send and receipt persistence.
// Pool uses its own transactions. A crash after claim leaves the seat held.
export function command(pool, db, [op, raw, value], call = orca, scan = null, ready = () => true) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const id = bare(raw)
    if (op === 'cancel' && /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw))) return pool.cancelPrompt(Number(raw))
    if (op === 'status') return { prompts: pool.promptStatus(), ...pool.status(), receipts: db.prepare('SELECT * FROM five_receipts').all() }
    if (op === 'release' && id) {
      db.prepare('DELETE FROM five_receipts WHERE chat=?').run(id)
      return pool.release(id)
    }
    const { busy, eligible } = snapshot(call)
    if (op === 'reserve' && id) return !busy.includes(id) && pool.reserve(id, bare(value) ?? null, busy)
    if (op === 'interruption' && id && eligible.has(id) && eligible.get(id) === value) {
      const queued = pool.enqueue(id, id + '/' + value)
      if (queued) db.prepare('DELETE FROM five_receipts WHERE chat=?').run(id)
      return queued
    }
    if (op !== 'tick') throw Error('Unknown command or stale interruption')
    for (const { chat, request } of db.prepare('SELECT * FROM five_receipts').all()) {
      const r = call('wait', request, '--timeout', '1')
      if (r.requestId !== request || r.status !== 'done' || !eligible.has(chat)) continue
      db.prepare('DELETE FROM five_receipts WHERE chat=?').run(chat)
      pool.release(chat)
    }
    pool.observePrompts({busy, eligible})
    if (scan) {
      const held = new Set(pool.status().active.map(row => row.id))
      for (const [key, at] of scan(eligible)) {
        if (!held.has(key)) pool.enqueue(key, 'auto/' + key + '/' + at)
      }
    }
    const sent = []
    for (let n = 0; n < SESSION_LIMIT; n++) {
      if (!ready()) break
      const current = snapshot(call)
      const prompt = pool.claimPrompt(current)
      if (prompt) {
        let accepted = false
        try {
          const check = snapshot(call)
          if (check.eligible.get(prompt.chat) !== prompt.stamp || !ready()) throw Error()
          const target = 'orca_session_id:' + prompt.chat
          const response = call === orca ? transmit(target, prompt.text) : call('send', target, prompt.text)
          const req = confirmed(response, prompt.chat)
          db.prepare('INSERT INTO five_receipts VALUES (?, ?)').run(prompt.chat, req)
          sent.push(prompt.chat)
          accepted = true
        } catch {
          throw Error('Queued prompt delivery unconfirmed; seat held for review')
        } finally {
          pool.finishPrompt(prompt.seq, accepted)
        }
        continue
      }
      if (pool.promptStatus().some(p => p.state === 'waiting')) break
      const valid = scan?.(current.eligible)
      const chat = pool.claim(current.busy, (key, event) =>
        current.eligible.has(key) && (event === key + '/' + current.eligible.get(key)
          || (valid?.has(key) && event === 'auto/' + key + '/' + valid.get(key))))
      if (!chat) break
      if (!ready()) throw Error('Hook coverage changed; seat held for review')
      const r = call('send', 'orca_session_id:' + chat,
        'Resume the interrupted task within its original authorization. Check existing work first. Stop if blocked or cancelled.')

      db.prepare('INSERT INTO five_receipts VALUES (?, ?)').run(chat, confirmed(r, chat))
      sent.push(chat)
    }
    return sent
  } finally {
    db.exec('COMMIT')
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [file, op, ...args] = process.argv.slice(2)
  const scan = process.env.FIVE_ORCA_DB
    ? eligible => discover(process.env.FIVE_ORCA_DB, eligible) : null
  if (file === 'preview' && !op) {
    if (!scan) throw Error('Set FIVE_ORCA_DB to the local Orca session domain database')
    const { busy, eligible } = snapshot(orca)
    console.log(JSON.stringify({ busy: busy.length, idleChats: eligible.size, interrupted: scan(eligible).size }))
    process.exitCode = 0
  } else {
  if (!file || file === ':memory:' || !op) throw Error('Expected shared database path and operation')
  if (op === 'coverage' || op === 'hook-config') {
    const result = op === 'coverage' ? dispatchCoverage(file) : {hooks:expectedGroups(file)}
    console.log(JSON.stringify(result,null,2))
    process.exitCode = result.ready === false ? 2 : 0
  } else {
  const ready = () => dispatchCoverage(file).ready
  const pool = new Pool(file)
  const db = receipts(file + '.receipts')
  try {
    if (op === 'watch') {
      entry()
      for (;;) {
        if (!ready()) {
          await sleep(5000)
          continue
        }
        try {
          if (process.env.FIVE_ORCA_DB) {
            const {reap} = await import('./five-reap.mjs')
            reap(file, process.env.FIVE_ORCA_DB, snapshot(orca), {apply:true})
          }
          const sent = command(pool, db, ['tick'], orca, scan, ready)
          if (ready()) pool.pulse()
          if (sent.length) console.log(JSON.stringify({ sent }))
        } catch {
          console.error('Tick failed. Check coverage, pending receipts and unknown deliveries.')
        }
        await sleep(5000)
      }
    } else {
      if (op === 'tick' && !ready()) throw Error('Incomplete hook coverage')
      const result = command(pool, db, [op, ...args], orca, scan, ready)
      console.log(JSON.stringify(result))
      if (result === false) process.exitCode = 2
    }
  } finally {
    db.close()
    pool.close()
  }
}
}

}
