import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

// Orca desktop ships its CLI as a Node entry point. Keep text off the OS
// command line, including when it begins with an option-looking string.
export function entry() {
  const exe = process.env.ORCA_CLI_COMMAND
  if (!exe || !isAbsolute(exe)) throw Error('Expected absolute ORCA_CLI_COMMAND')
  const cli = resolve(dirname(exe), '../app.asar.unpacked/out/cli/index.js')
  if (!existsSync(cli)) throw Error('Packaged Orca CLI missing')
  return cli
}

export function transmit(target, text) {
  const p = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    input: JSON.stringify({target,text}), encoding:'utf8', windowsHide:true, timeout:15000,
    maxBuffer:8388608
  })
  try {
    const reply = JSON.parse(p.stdout)
    if (p.status === 0 && reply.ok === true && reply.result) return reply.result
  } catch {}
  throw Error('Delivery unconfirmed')
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const {target,text} = JSON.parse(readFileSync(0,'utf8'))
    const cli = createRequire(import.meta.url)(entry())
    await cli.main(['agent','send','--id='+target,'--text='+text,'--environment','local','--json'])
  } catch {
    process.exitCode = 1
  }
}
