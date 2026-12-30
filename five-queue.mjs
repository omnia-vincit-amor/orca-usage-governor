import { SESSION_LIMIT } from './five-limit.mjs'
const TTL = 24 * 60 * 60 * 1000
export function schema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_watch (singleton INTEGER PRIMARY KEY, beat INTEGER);
    CREATE TABLE IF NOT EXISTS prompt_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, turn TEXT NOT NULL,
      created INTEGER NOT NULL, state TEXT NOT NULL, stamp TEXT, body TEXT,
      UNIQUE(chat,turn)
    );
    CREATE INDEX IF NOT EXISTS prompt_pending ON prompt_queue(state,seq)
  `)
}

export function alive(db) {
  const age = Date.now() - db.prepare('SELECT beat FROM prompt_watch WHERE singleton=1').get()?.beat
  return age >= 0 && age < 30000
}

export function pending(db) {
  return !!db.prepare("SELECT 1 FROM prompt_queue WHERE state='waiting' LIMIT 1").get()
}

// Called under the same write lock as the admission decision.
export function queueText(db,chat,turn,e) {
  if (!alive(db) || typeof e.prompt !== 'string' || !e.prompt.trim() ||
      e.prompt.includes('\0') || Buffer.byteLength(e.prompt) > 65536 ||
      /^\s*\//.test(e.prompt)) return null
  for (const k of ['attachments','images','files','input_items','local_images']) {
    if (e[k] != null && (!Array.isArray(e[k]) || e[k].length)) return null
  }
  // Keep a single pending intent per chat. A second request must not silently replace it.
  if (db.prepare("SELECT 1 FROM prompt_queue WHERE chat=? AND state IN ('waiting','sending','unknown')").get(chat)) return null
  const r = db.prepare("INSERT OR IGNORE INTO prompt_queue(chat,turn,created,state,body) VALUES (?,?,?,'waiting',?)")
    .run(chat,turn,Date.now(),e.prompt)
  return r.changes ? r.lastInsertRowid : null
}

export function observe(db,{busy,eligible}) {
  const now = Date.now()
  for (const {seq,chat,created,stamp} of db.prepare("SELECT seq,chat,created,stamp FROM prompt_queue WHERE state='waiting'").all()) {
    const at = eligible.get(chat)
    if (now-created >= TTL || now < created || (stamp !== null && (at !== stamp || busy.includes(chat)))) {
      db.prepare("UPDATE prompt_queue SET state='stale',body=NULL WHERE seq=?").run(seq)
    } else if (stamp === null && at && !busy.includes(chat)) {
      db.prepare('UPDATE prompt_queue SET stamp=? WHERE seq=?').run(at,seq)
    }
  }
}

export function claimText(db,snapshot,ids,take) {
  observe(db,snapshot)
  if (ids.size >= SESSION_LIMIT) return null
  const row = db.prepare("SELECT seq,chat,stamp,body AS text FROM prompt_queue WHERE state='waiting' AND stamp IS NOT NULL ORDER BY seq LIMIT 1").get()
  if (!row || ids.has(row.chat) || row.stamp !== snapshot.eligible.get(row.chat)) return null
  take(row.chat)
  db.prepare("UPDATE prompt_queue SET state='sending',body=NULL WHERE seq=?").run(row.seq)
  return {...row}
}
