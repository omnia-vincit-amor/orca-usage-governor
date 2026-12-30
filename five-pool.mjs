import {readFileSync,readdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {config} from './five-hooks.mjs'

// Observe only hook declarations, never login files. Recognize the host's
// generated TOML layout conservatively; unfamiliar representations pause sends.
function trust(home, event, index) {
  const file = join(home,'hooks.json')
  const label = event.replace(/([A-Z])/g,'_$1').slice(1).toLowerCase()
  const key = file + ':' + label + ':' + index + ':0'
  const sections = readFileSync(join(home,'config.toml'),'utf8').split(/(?=^\[)/m)
  const found = sections.filter(s => s.startsWith("[hooks.state.'"+key+"']") ||
    s.startsWith('[hooks.state.' + JSON.stringify(key) + ']'))
  if (found.length !== 1 || /^\s*enabled\s*=\s*false/m.test(found[0])) return null
  return found[0].match(/^trusted_hash\s*=\s*"(sha256:[a-f0-9]{64})"\s*$/m)?.[1] ?? null
}

function inspect(home, expected) {
  const {hooks} = JSON.parse(readFileSync(join(home,'hooks.json'),'utf8').replace(/^\uFEFF/,''))
  return Object.entries(expected).map(([event,[group]])=>{
    const rows = hooks[event] ?? []
    const indexes = rows.flatMap((row,i)=>isDeepStrictEqual(row,group) ? [i] : [])
    return indexes.length === 1 ? trust(home,event,indexes[0]) : null
  })
}

export function expectedGroups(db) {
  const groups = config(resolve(db)).hooks
  if (process.platform === 'win32') {
    for (const [group] of Object.values(groups)) {
      const hook = group.hooks[0]
      const words = hook.command.split(' ')
      const body = Buffer.from(words.pop(),'base64').toString('utf16le')
      const guard = 'if (!$env:ORCA_AGENT_SESSION_ID) { Write-Output "{}"; exit 0 }; '
      hook.command = words.join(' ')+' '+Buffer.from(guard+body,'utf16le').toString('base64')
    }
  }
  return groups
}

export function coverage(db, source = join(homedir(),'.codex'),
  root = join(process.env.APPDATA ?? homedir(),'orca','codex-accounts')) {
  let accounts=0, covered=0, trusted=0
  try {
    const expected = expectedGroups(db)
    const homes = readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory() || d.isSymbolicLink())
    accounts = homes.length
    const hashes = inspect(source,expected)
    trusted = hashes.filter(Boolean).length
    for (const d of homes) {
      if (d.isSymbolicLink()) continue
      try {
        const actual = inspect(join(root,d.name,'home'),expected)
        if (actual.every((v,i)=>v && v===hashes[i])) covered++
      } catch { /* incomplete, stale or changing home */ }
    }
    return {accounts,covered,trusted,ready:accounts>0 && covered===accounts && trusted===hashes.length}
  } catch { return {accounts,covered,trusted,ready:false} }
}
