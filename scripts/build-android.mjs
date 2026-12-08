import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { existsSync, readdirSync } from 'node:fs'
const root = resolve(import.meta.dirname, '..')
const env = { ...process.env }
const localJdks = join(root, '.android-tools/jdk')
if (existsSync(localJdks)) env.JAVA_HOME = join(localJdks, readdirSync(localJdks)[0])
env.GRADLE_USER_HOME ||= join(root, '.android-tools/gradle')
const command = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
const result = spawnSync(command, [process.argv[2] || 'assembleDebug', '--console=plain'], {
  cwd: join(root, 'android'),
  env,
  stdio: 'inherit',
  shell: process.platform === 'win32'
})
if (result.error) throw result.error
process.exit(result.status || 0)
