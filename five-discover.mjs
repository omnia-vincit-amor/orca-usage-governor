import { DatabaseSync } from 'node:sqlite'

// Private Orca schema. Read only structured metadata, never prompts or replies.
// A lifecycle marker alone also covers user cancellations.
export function candidates(db, eligible) {
  const rows = db.prepare(`
    SELECT session_id, last_activity_at
    FROM agent_session_records r JOIN journal_chat_state s USING(session_id)
    WHERE record_json->>'$.lastTurn.state' = 'settled'
      AND record_json->>'$.lastTurn.outcome' = 'interruption'
      AND record_json->>'$.usageLimitContinueCancel' IS NULL
      AND s.queue_manual_stop_json IS NULL AND s.queue_latest_stop_json IS NULL
      AND s.queue_lost_held_json IS NULL
      AND (SELECT CASE WHEN lifecycle_state='interrupted'
          AND payload_json->>'$.body.outcome'='interruption'
          AND unverified_end=0 AND queue_failed_outcome=0 THEN 1 ELSE 0 END
        FROM journal_items j WHERE j.session_id=r.session_id AND j.epoch=s.epoch
          AND j.root=1 AND j.turn_marker=1
        ORDER BY j.ordinal DESC LIMIT 1)=1
    ORDER BY last_activity_at, session_id
  `).all()
  return new Map(rows.filter(row => Number.isSafeInteger(row.last_activity_at)
    && eligible.get(row.session_id) === String(row.last_activity_at))
    .map(row => [row.session_id, String(row.last_activity_at)]))
}

export function discover(path, eligible) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000')
    return candidates(db, eligible)
  } finally {
    db.close()
  }
}
