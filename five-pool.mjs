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
  root = join(process.env.APPDATA ?? homedir(),'orca','codex-accounts'), inventory=null) {
  let accounts=0, covered=0, trusted=0
  try {
    const expected = expectedGroups(db)
    const homes = readdirSync(root,{withFileTypes:true}).filter(d=>d.isDirectory() || d.isSymbolicLink())
    accounts = homes.length
    const verified = new Set(); const hashes = inspect(source,expected)
    trusted = hashes.filter(Boolean).length
    for (const d of homes) {
      if (d.isSymbolicLink()) continue
      try {
        const actual = inspect(join(root,d.name,'home'),expected)
        if (actual.every((v,i)=>v && v===hashes[i])) { covered++; verified.add(d.name) }
      } catch { /* incomplete, stale or changing home */ }
    }
    if (inventory) return {accounts,covered,trusted,mode:"active",ready:trusted===hashes.length && covered>=Math.min(accounts,5) && runtimeCovered(root,homes,verified,inventory())}
    return {accounts,covered,trusted,ready:accounts>0 && covered===accounts && trusted===hashes.length}
  } catch { return {accounts,covered,trusted,ready:false} }
}

import {spawnSync} from 'node:child_process'
import {isAbsolute} from 'node:path'

// Local inventory only. Do not log the CLI response, command lines or identities.
function localInventory() {
  const cli = process.env.ORCA_CLI_COMMAND
  if (process.platform !== 'win32' || !cli || !isAbsolute(cli)) throw Error('Unsupported host')
  function read(bin, args) {
    const p = spawnSync(bin,args,{encoding:'utf8',windowsHide:true,timeout:5000})
    if (p.status !== 0) throw Error('Inventory unavailable')
    return JSON.parse(p.stdout)
  }
  const reply = read(cli,['account','list','--agent','codex','--json'])
  if (!reply.ok) throw Error('No local pool')
  const ps = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const lines = read(ps,['-NoProfile','-NonInteractive','-Command',
    `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $rows=@(Get-CimInstance Win32_Process -Filter "Name='codex.exe'" | ForEach-Object { if (!$_.CommandLine) {throw 'Unknown runtime'}; if ($_.CommandLine -match '\\bapp-server\\b') {$_.CommandLine} }); ConvertTo-Json -Compress -InputObject $rows`])
  return {pool:reply.result, lines}
}

export function runtimeCovered(root, homes, verified, {pool,lines}) {
  const ids = new Set(pool.accounts.map(a=>a.id))
  if (!Array.isArray(lines) || !lines.length || !ids.size ||
      ids.size !== homes.length || ids.size !== pool.accounts.length ||
      homes.some(d=>d.isSymbolicLink() || !ids.has(d.name)) ||
      pool.accounts.some(a=>a.managedHomeRuntime !== 'host') ||
      !verified.has(pool.activeAccountId) ||
      pool.activeAccountIdsByRuntime?.host !== pool.activeAccountId) return false
  return lines.every(line=>{
    const text=line.replaceAll('\\\\','\\').toLowerCase()
    const hits = [...ids].filter(id=>text.includes(join(root,id,'home').toLowerCase()+'\\'))
    return hits.length===1 && verified.has(hits[0])
  })
}
export function dispatchCoverage(db) { return coverage(db,undefined,undefined,process.env.FIVE_ACTIVE_POOL==="1" ? localInventory : null) }
