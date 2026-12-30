import { SESSION_LIMIT } from './five-limit.mjs'
import { schema, alive, pending, observe, claimText } from './five-queue.mjs'
import { DatabaseSync } from 'node:sqlite'

function key(value) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.includes('\0')) {
    throw new TypeError('Expected a nonempty session or event ID')
  }
  return value
}

// Every launcher must use the same local database. Reservations survive
// crashes: time alone cannot prove the underlying session stopped.
export class Pool {
  #db
  constructor(path) {
    this.#db = new DatabaseSync(path, { timeout: 10000 })
    schema(this.#db)
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS seats(id TEXT PRIMARY KEY, parent TEXT);
      CREATE TABLE IF NOT EXISTS backlog(seq INTEGER PRIMARY KEY, id TEXT UNIQUE);
      CREATE TABLE IF NOT EXISTS interruptions(id TEXT, event TEXT, PRIMARY KEY(id,event));
    `)
  }

  #atomic(fn) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #occupied(workingIds) {
    if (!Array.isArray(workingIds)) throw new TypeError('Expected working session IDs')
    const ids = new Set(workingIds.map(key))
    for (const { id } of this.#db.prepare('SELECT id FROM seats').all()) ids.add(id)
    return ids
  }

  #take(id, parent) {
    this.#db.prepare('INSERT INTO seats VALUES (?, ?)').run(id, parent)
    this.#db.prepare('DELETE FROM backlog WHERE id=?').run(id)
  }

  reserve(id, parent = null, workingIds = []) {
    key(id)
    if (parent !== null && key(parent) === id) throw new Error('Self-parent')
    return this.#atomic(() => {
      const ids = this.#occupied(workingIds)
      if (ids.size >= SESSION_LIMIT || ids.has(id) || (parent !== null && !ids.has(parent))) return false
      this.#take(id, parent)
      return true
    })
  }

  release(id) {
    return this.#atomic(() => {
      const seats = this.#db.prepare('DELETE FROM seats WHERE id=?').run(key(id))
      const queue = this.#db.prepare('DELETE FROM backlog WHERE id=?').run(id)
      return seats.changes + queue.changes > 0
    })
  }

  // Only call for a confirmed interruption of the current turn.
  enqueue(id, eventId) {
    return this.#atomic(() => {
      const result = this.#db.prepare('INSERT OR IGNORE INTO interruptions VALUES (?, ?)')
        .run(key(id), key(eventId))
      if (!result.changes) return false
      this.#db.prepare('DELETE FROM seats WHERE id=?').run(id)
      return !!this.#db.prepare('INSERT OR IGNORE INTO backlog(id) VALUES (?)').run(id).changes
    })
  }

  claim(workingIds, eligible = () => true) {
    return this.#atomic(() => {
      const ids = this.#occupied(workingIds)
      if (alive(this.#db) && pending(this.#db)) return null
      const remove = this.#db.prepare('DELETE FROM backlog WHERE id=?')
      for (const id of ids) remove.run(id)
      if (ids.size >= SESSION_LIMIT) return null
      const next = this.#db.prepare(`
        SELECT b.id, (SELECT event FROM interruptions i WHERE i.id=b.id ORDER BY rowid DESC LIMIT 1) AS event
        FROM backlog b ORDER BY b.seq
      `).all().find(({ id, event }) => eligible(id, event) === true)
      if (!next) return null
      this.#take(next.id, null)
      return next.id
    })
  }

  status() {
    return this.#atomic(() => ({
      active: this.#db.prepare('SELECT id, parent FROM seats ORDER BY rowid').all().map(row => ({ ...row })),
      queued: this.#db.prepare('SELECT id FROM backlog ORDER BY seq').all().map(row => row.id),
    }))
  }

  pulse() {
    this.#db.prepare('INSERT OR REPLACE INTO prompt_watch VALUES (1,?)').run(Date.now())
  }

  promptStatus() {
    return this.#db.prepare('SELECT seq,chat,state,created FROM prompt_queue ORDER BY seq').all().map(r=>({...r}))
  }

  cancelPrompt(seq) {
    return !!this.#db.prepare("UPDATE prompt_queue SET state='cancelled',body=NULL WHERE seq=? AND state='waiting'").run(seq).changes
  }

  observePrompts(snapshot) {
    this.#atomic(()=>observe(this.#db,snapshot))
  }

  claimPrompt(snapshot) {
    return this.#atomic(()=>claimText(this.#db,snapshot,this.#occupied(snapshot.busy),chat=>this.#take(chat,null)))
  }

  finishPrompt(seq,accepted) {
    return !!this.#db.prepare("UPDATE prompt_queue SET state=? WHERE seq=? AND state='sending'")
      .run(accepted === true ? 'accepted' : 'unknown',seq).changes
  }

  close() { this.#db.close() }
}
