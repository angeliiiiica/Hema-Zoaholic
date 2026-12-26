// Include notices from installed runtime packages in redistributable builds.
// Source control contains the generator, never a local dependency tree.
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const frontend = join(root, 'frontend')
const { packages } = JSON.parse(await readFile(join(frontend, 'package-lock.json'), 'utf8'))
const notices = []
for (const [name, pkg] of Object.entries(packages)) {
  if (!name.startsWith('node_modules/') || name.includes('..') || pkg.dev) continue
  const folder = join(frontend, name)
  const files = await readdir(folder, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT' && pkg.optional) return []
    throw error
  })
  if (!files.length) continue
  const texts = files.filter(file => file.isFile() && /^(license|licence|notice|copying)([.-].*)?$/i.test(file.name))
  const label = (pkg.name || name.split('node_modules/').at(-1)) + ' ' + pkg.version
  const block = [label, String(pkg.license || 'See package source')]
  for (const file of texts.sort((a, b) => a.name.localeCompare(b.name))) {
    block.push((await readFile(join(folder, file.name), 'utf8')).trim())
  }
  if (pkg.resolved?.startsWith('https://registry.npmjs.org/')) block.push(pkg.resolved)
  notices.push(block.join('\n\n'))
}
await mkdir(join(root, 'target'), { recursive: true })
await writeFile(join(root, 'target/console-notices.txt'), notices.join('\n\n' + '='.repeat(64) + '\n\n') + '\n')
