// Fast desktop rebuild, second half: swap freshly built files into an already packaged app.
//
// The full packager reinstalls the whole runtime and reruns electron-builder (~10 minutes). After
// `pnpm run build --profile local` has refreshed every workspace package's lib/, only the files that
// changed need to go into resources/app.asar. This rewrites the archive entry by entry, taking a
// workspace file wherever its built output differs, keeping every entry's unpacked flag, and updates
// dsh/desktop-runtime.json so its per-file hashes still describe the tree.
//
// shortcut: dependency or package.json changes still need the full build-exe.ps1, since only lib/,
// locale/ and renderer/ files are swapped.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const APP = process.argv[2] ?? join(ROOT, 'apps/desktop/.desktop-build/targets/win-x64/unsigned-artifacts/win-unpacked')
const ARCHIVE = join(APP, 'resources', 'app.asar')
const pnpmDir = join(ROOT, 'node_modules', '.pnpm')
const asarDir = readdirSync(pnpmDir).filter(d => d.startsWith('@electron+asar@')).sort().at(-1)
if (asarDir === undefined) throw new Error('fast patch: @electron/asar is not installed')
const asar = createRequire(import.meta.url)(join(pnpmDir, asarDir, 'node_modules', '@electron', 'asar'))

const sha = buf => createHash('sha256').update(buf).digest('hex')
const posix = p => p.split(sep).join('/')
const SWAPPABLE = /^(lib|locale|renderer)\//

// Workspace package name -> directory, for dsh/node_modules/<name>/ entries.
const workspace = new Map()
for (const base of ['packages', 'vendor', 'vendor/im', 'apps']) {
  const top = join(ROOT, base)
  if (!existsSync(top)) continue
  for (const group of readdirSync(top).filter(g => statSync(join(top, g)).isDirectory())) {
    const candidates = base === 'packages' ? readdirSync(join(top, group), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(top, group, e.name)) : [join(top, group)]
    for (const dir of candidates) {
      const manifest = join(dir, 'package.json')
      if (!existsSync(manifest)) continue
      try { workspace.set(JSON.parse(readFileSync(manifest, 'utf8')).name, dir) } catch { /* not a package */ }
    }
  }
}

/** The workspace file that should replace one archive path, if any. */
function sourceOf(path) {
  if (SWAPPABLE.test(path)) return join(ROOT, 'apps', 'desktop', path)
  const m = /^dsh\/node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(path)
  if (m === null || !SWAPPABLE.test(m[2])) return undefined
  const dir = workspace.get(m[1])
  return dir === undefined ? undefined : join(dir, m[2])
}

// Walk the archive header in order.
const entries = []
;(function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (child.files !== undefined) { entries.push({ type: 'directory', path, unpacked: child.unpacked === true }); walk(child, path) }
    else if (child.link !== undefined) entries.push({ type: 'link', path, link: child.link, unpacked: child.unpacked === true })
    else entries.push({ type: 'file', path, size: child.size, executable: child.executable === true, unpacked: child.unpacked === true })
  }
})(asar.getRawHeader(ARCHIVE).header, '')

const original = path => {
  const e = entries.find(x => x.path === path)
  return e?.unpacked ? readFileSync(join(`${ARCHIVE}.unpacked`, path)) : asar.extractFile(ARCHIVE, path.split('/').join(sep))
}

// Decide replacements, and new built files next to replaced ones (tsdown can add chunks).
const replaced = new Map()
const known = new Set(entries.map(e => e.path))
const touchedDirs = new Set()
for (const e of entries) {
  if (e.type !== 'file') continue
  const source = sourceOf(e.path)
  if (source === undefined || !existsSync(source)) continue
  const next = readFileSync(source)
  if (next.length === e.size && sha(next) === sha(original(e.path))) continue
  replaced.set(e.path, next)
  touchedDirs.add(e.path.slice(0, e.path.lastIndexOf('/')))
}
const added = []
for (const dir of touchedDirs) {
  const source = sourceOf(`${dir}/x`)
  if (source === undefined) continue
  const srcDir = dirname(source)
  for (const name of readdirSync(srcDir)) {
    const path = `${dir}/${name}`
    if (known.has(path) || !statSync(join(srcDir, name)).isFile() || name.endsWith('.map') || name.endsWith('.tsbuildinfo')) continue
    const parentUnpacked = entries.find(x => x.path === dir)?.unpacked === true
    added.push({ type: 'file', path, executable: false, unpacked: parentUnpacked })
    replaced.set(path, readFileSync(join(srcDir, name)))
  }
}

if (replaced.size === 0) { console.log('fast patch: app.asar is already up to date'); process.exit(0) }

// Keep the runtime descriptor's per-file hashes in step with what changed under dsh/.
const DESCRIPTOR = 'dsh/desktop-runtime.json'
const descriptor = JSON.parse(original(DESCRIPTOR).toString('utf8'))
const byPath = new Map(descriptor.files.map(f => [f.path, f]))
for (const [path, buf] of replaced) {
  if (!path.startsWith('dsh/')) continue
  const rel = path.slice(4)
  const entry = byPath.get(rel)
  if (entry !== undefined) { entry.bytes = buf.length; entry.sha256 = sha(buf) }
  else if (descriptor.files.length > 0) descriptor.files.push({ path: rel, bytes: buf.length, sha256: sha(buf), executable: false })
}
descriptor.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
replaced.set(DESCRIPTOR, Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`))

const streams = [...entries, ...added].map((e) => {
  if (e.type === 'directory') return { type: 'directory', path: e.path, unpacked: e.unpacked }
  if (e.type === 'link') return { type: 'link', path: e.path, symlink: e.link, unpacked: e.unpacked, stat: { mode: 0o644, size: 0 }, streamGenerator: () => Readable.from([]) }
  const content = () => replaced.get(e.path) ?? original(e.path)
  const size = replaced.get(e.path)?.length ?? e.size
  return { type: 'file', path: e.path, unpacked: e.unpacked, stat: { mode: e.executable ? 0o755 : 0o644, size }, streamGenerator: () => Readable.from([content()]) }
})

const TEMP = `${ARCHIVE}.next`
rmSync(TEMP, { force: true })
rmSync(`${TEMP}.unpacked`, { recursive: true, force: true })
const ws = await asar.createPackageFromStreams(TEMP, streams)
if (!ws.closed) await new Promise((resolve, reject) => { ws.once('close', resolve); ws.once('error', reject) })
rmSync(ARCHIVE, { force: true })
rmSync(`${ARCHIVE}.unpacked`, { recursive: true, force: true })
renameSync(TEMP, ARCHIVE)
if (existsSync(`${TEMP}.unpacked`)) renameSync(`${TEMP}.unpacked`, `${ARCHIVE}.unpacked`)
console.log(`fast patch: swapped ${String(replaced.size - 1)} file(s) into app.asar`)
for (const path of [...replaced.keys()].filter(p => p !== DESCRIPTOR).slice(0, 40)) console.log(`  ${posix(path)}`)
