import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const target = resolve(root, '.android-tools/substore')
await mkdir(target, { recursive: true })
const version = '2.44.41'
const digest = '3b840432213b48bfdfbc7e5332fdf0e3c5a9cea2c8050979c79d188bfbfedb00'
const path = resolve(target, 'sub-store.min.js')
let content = existsSync(path) ? await readFile(path) : undefined
if (!content || createHash('sha256').update(content).digest('hex') !== digest) {
  const response = await fetch(`https://github.com/sub-store-org/Sub-Store/releases/download/${version}/sub-store.min.js`)
  if (!response.ok) throw new Error(`Sub-Store download: HTTP ${response.status}`)
  content = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(content).digest('hex') !== digest) throw new Error('Sub-Store SHA-256 mismatch')
  await writeFile(path, content)
}
if (!existsSync(resolve(target, 'LICENSE'))) {
  const response = await fetch(`https://raw.githubusercontent.com/sub-store-org/Sub-Store/${version}/LICENSE`)
  if (!response.ok) throw new Error(`Sub-Store license: HTTP ${response.status}`)
  await writeFile(resolve(target, 'LICENSE'), await response.text())
}
