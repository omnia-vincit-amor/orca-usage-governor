import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'

// Evidence is limited to the current journal epoch and the exact hook turn.
// No user messages, tool inputs or provider error detail leave the host database.
function proven(pool, journal, row, busy, eligible) {
  const {seat, turn} = row
  const [,root,child] = seat.split(':')
  if (!root || !child || !turn || seat !== 'child:'+root+':'+child ||
      busy.includes(root) || busy.includes(child) || busy.includes(seat) ||
      !eligible.has(root) || ![root,child,turn].every(id=>/^[\w-]+$/.test(id))) return false
  if (pool.prepare('SELECT 1 FROM seats WHERE id=? OR parent=?').get(root,seat)) return false
  const parent = journal.prepare(`
    SELECT epoch,last_activity_at FROM journal_chat_state JOIN agent_session_records USING(session_id)
    WHERE session_id=? AND record_json->>'$.lastTurn.state'='settled'`).get(root)
  if (!Number.isSafeInteger(parent?.last_activity_at) ||
      String(parent.last_activity_at)!==eligible.get(root)) return false

  const events = journal.prepare(`
    SELECT sequence,sequence_index,kind,turn_item_id,codex_turn_id,lifecycle_state,
           live_work,unverified_end,hidden,root,
           CASE WHEN kind='status' AND payload_json->>'$.body.failure.kind'='usageLimitReached'
             AND payload_json->>'$.body.providerFrame.kind'='notification:error'
             AND json_type(payload_json,'$.body.providerFrame.payload.truncated')='false'
           THEN payload_json->>'$.body.providerFrame.payload.head' END AS frame
    FROM journal_items WHERE session_id=? AND epoch=? AND producer_agent_id=?
    ORDER BY sequence,sequence_index`).all(root,parent.epoch,child)
  if (events.some(e=>e.live_work!==0 || e.unverified_end!==0 || e.hidden!==0 || e.root!==0)) return false
  const matches = events.filter(e=>{
    if (!e.frame) return false
    try {
      const frame=JSON.parse(e.frame)
      return frame.threadId===child && frame.turnId===turn && frame.willRetry===false
    } catch { return false }
  })
  if (matches.length!==1) return false

  // A later turn may already have finished without clearing the older binding.
  // Require its own end hook and only closed tool calls bracketed by ended messages.
  const later=events.slice(events.indexOf(matches[0])+1)
  const ended=pool.prepare('SELECT 1 FROM hook_ended WHERE seat=? AND turn=?')
  let group=null
  for (const e of later) {
    if (e.sequence<=matches[0].sequence || !e.turn_item_id) return false
    if (e.kind==='message' && e.lifecycle_state==='completed' && e.codex_turn_id &&
        e.codex_turn_id!==turn && ended.get(seat,e.codex_turn_id)) {
      group=e.turn_item_id
    } else if (e.kind!=='tool-call' || e.turn_item_id!==group ||
               e.lifecycle_state!=='completed' || e.codex_turn_id!==null) return false
  }
  return !later.length || later.at(-1).kind==='message'
}

export function reap(poolPath, orcaDbPath, {busy,eligible}, {apply=false}={}) {
  if (!existsSync(poolPath) || !existsSync(orcaDbPath) || !Array.isArray(busy) ||
      !(eligible instanceof Map) || typeof apply!=='boolean') throw Error('Incomplete recovery inputs')
  const pool=new DatabaseSync(poolPath,{readOnly:!apply,timeout:1500})
  let journal
  const counts={checked:0,proven:0,released:0}
  try {
    journal=new DatabaseSync(orcaDbPath,{readOnly:true,timeout:1000})
    pool.exec(apply?'BEGIN IMMEDIATE':'BEGIN')
    journal.exec('BEGIN')
    if (pool.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='hook_turns'").get()) {
      const rows=pool.prepare("SELECT seat,turn FROM hook_turns JOIN seats ON id=seat WHERE seat LIKE 'child:%'").all()
      for (const row of rows) {
        counts.checked++
        if (!proven(pool,journal,row,busy,eligible)) continue
        counts.proven++
        if (!apply) continue
        const {seat,turn}=row
        pool.prepare('INSERT OR IGNORE INTO hook_ended VALUES (?,?)').run(seat,turn)
        if (pool.prepare('DELETE FROM hook_turns WHERE seat=? AND turn=?').run(seat,turn).changes!==1 ||
            pool.prepare('DELETE FROM seats WHERE id=?').run(seat).changes!==1) throw Error('Binding changed')
        counts.released++
      }
    }
    journal.exec('COMMIT')
    pool.exec('COMMIT')
    return counts
  } finally {
    journal?.close()
    pool.close() // Any interrupted transaction rolls back.
  }
}
