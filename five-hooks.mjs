import { SESSION_LIMIT } from './five-limit.mjs'
import { alive, pending, queueText } from './five-queue.mjs'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { Pool } from './five.mjs'
import { snapshot } from './five-cli.mjs'

const events = ['UserPromptSubmit','PreToolUse','SubagentStart','SubagentStop','Stop','Interrupt']
const tools = /^(?:.*\.)?(?:spawn_agent|Agent|followup_task|resume_agent)$/
function id(x) {
  if (typeof x !== 'string' || !x || x.trim() !== x || x.includes('\0')) throw Error('Missing ID')
  return encodeURIComponent(x)
}

export function hook(path, root, e, inventory, onQueued = () => {}) {
  const kind = e.hook_event_name
  if (!events.includes(kind)) throw Error('Unknown event')
  if (kind === 'PreToolUse' && !tools.test(e.tool_name)) return true
  id(root)
  const child = a => 'child:' + id(root) + ':' + id(a)
  const agent = e.agent_id ? child(e.agent_id) : root
  const end = ['Stop','Interrupt','SubagentStop'].includes(kind)
  const turn = id(e.turn_id)
  if (kind.startsWith('Subagent') && !e.agent_id) throw Error('Missing child')
  const working = end ? [] : inventory()
  new Pool(path).close()
  const db = new DatabaseSync(path, { timeout: 5000 })
  const run = (q,...a) => db.prepare(q).run(...a)
  const get = (q,...a) => db.prepare(q).get(...a)
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS hook_turns(seat TEXT PRIMARY KEY, turn TEXT);
      CREATE TABLE IF NOT EXISTS hook_calls(token TEXT PRIMARY KEY, root TEXT, pending INTEGER);
      CREATE TABLE IF NOT EXISTS hook_ended(seat TEXT, turn TEXT, PRIMARY KEY(seat,turn))`)
    const has = s => get('SELECT 1 FROM seats WHERE id=?',s)
    const add = (s,p) => {
      if (has(s)) return true
      const all = new Set([...working,...db.prepare('SELECT id FROM seats').all().map(r=>r.id),s])
      if (all.size > SESSION_LIMIT) return false
      run('INSERT INTO seats VALUES (?,?)',s,p)
      run('DELETE FROM backlog WHERE id=?',s)
      return true
    }
    let queued = null
    const decide = () => {
      if (end) {
        run('INSERT OR IGNORE INTO hook_ended VALUES (?,?)',agent,turn)
        if (run('DELETE FROM hook_turns WHERE seat=? AND turn=?',agent,turn).changes)
          run('DELETE FROM seats WHERE id=?',agent)
        return true
      }
      if (get('SELECT 1 FROM hook_ended WHERE seat=? AND turn=?',agent,turn)) return false
      if (kind === 'UserPromptSubmit' && agent === root) {
        if (get('SELECT 1 FROM prompt_queue WHERE chat=? AND turn=?',root,turn)) return false
        const prior = get("SELECT body FROM prompt_queue WHERE chat=? AND state='waiting'",root)
        if (prior) return false
        if (!has(root) && ((alive(db) && pending(db)) || !add(root,null))) {
          queued = queueText(db,root,turn,e)
          return false
        }
      }
      if (kind === 'PreToolUse') {
        if (!has(agent)) return false
        const token = 'pending:' + id(root) + ':' + id(e.tool_use_id)
        if (get('SELECT 1 FROM hook_calls WHERE token=?',token)) return false
        const fresh = /(?:spawn_agent|Agent)$/.test(e.tool_name)
        const seat = fresh ? token : child(e.tool_input?.target ?? e.tool_input?.id)
        if (has(seat) || !add(seat,agent)) return false
        run('INSERT INTO hook_calls VALUES (?,?,?)',token,root,+fresh)
        return true
      }
      if (kind === 'SubagentStart' && !has(agent)) {
        // Start does not carry the original tool_use_id. Consume one root-local credit.
        const pending = get(`SELECT token FROM hook_calls JOIN seats ON id=token
          WHERE root=? AND pending=1 ORDER BY hook_calls.rowid LIMIT 1`,root)
        if (pending) {
          run('UPDATE seats SET id=? WHERE id=?',agent,pending.token)
          run('UPDATE hook_calls SET pending=0 WHERE token=?',pending.token)
        }
      }
      if (!add(agent,agent === root ? null : root)) return false
      run('INSERT OR REPLACE INTO hook_turns VALUES (?,?)',agent,turn)
      return true
    }
    const ok = decide()
    db.exec(ok || queued ? 'COMMIT' : 'ROLLBACK')
    if (queued) onQueued(queued)
    return ok
  } finally { db.close() }
}

function inventory() {
  return snapshot(() => {
    const p = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca',
      ['agent','list','--environment','local','--json'],
      { windowsHide:true, timeout:5000, encoding:'utf8', maxBuffer:8388608 })
    if (p.status !== 0) throw Error('Inventory failed')
    const r = JSON.parse(p.stdout)
    if (!r.ok) throw Error('Inventory unavailable')
    return r.result
  }).busy
}

export function config(path) {
  const args = [process.execPath,'--disable-warning=ExperimentalWarning',fileURLToPath(import.meta.url),path]
  if (args.some(x=>/["\n\r$`%!]/.test(x))) throw Error('Unsafe shell path')
  let command = args.map(x=>'"'+x+'"').join(' ')
  if (process.platform === 'win32') {
    // Preserve exit 2 across PowerShell and cmd wrappers. Pass no event data in argv.
    const script = '& ' + command + '; exit $LASTEXITCODE'
    command = 'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
      Buffer.from(script,'utf16le').toString('base64')
  }
  return { hooks: Object.fromEntries(events.map(name=>[name,[{
    ...(name === 'PreToolUse' ? { matcher: tools.source } : {}),
    hooks:[{ type:'command',command, timeout:name === 'Interrupt' ? 3 : 30 }]
  }]])) }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [path, mode] = process.argv.slice(2)
  try {
    if (!path || !isAbsolute(path)) throw Error('Absolute database path required')
    if (mode === 'config') console.log(JSON.stringify(config(path),null,2))
    else {
      const event = JSON.parse(readFileSync(0,'utf8'))
      let seq
      if (!hook(path,process.env.ORCA_AGENT_SESSION_ID,event,inventory,n=>{seq=n})) {
        if (!seq) throw Error('Admission denied')
        console.error('Seven-session queue #' + seq + ': text saved locally for automatic delivery when available. Do not resubmit. Cancel with five-cli.mjs <db> cancel ' + seq)
        process.exitCode = 2
      } else console.log('{}')
    }
  } catch {
    console.error('Seven-session controller: capacity or identity unavailable. Inspect status before retrying.')
    process.exitCode = 2
  }
}
