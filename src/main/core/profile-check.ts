import { execFile } from 'child_process'
import path from 'path'
import { promisify } from 'util'
import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { mihomoCorePath } from '../utils/dirs'
import { prepareProfileDirectory, type PreparedProfile } from './factory'
import { createCoreEnvironment } from './startup-chain'

const execFileAsync = promisify(execFile)

export async function checkProfile(
  candidate: PreparedProfile,
  corePath = mihomoCorePath(candidate.appConfig.core)
): Promise<void> {
  const appConfig = candidate.appConfig
  const env = createCoreEnvironment({
    disableLoopbackDetector: appConfig.disableLoopbackDetector ?? false,
    disableEmbedCA: appConfig.disableEmbedCA ?? false,
    disableSystemCA: appConfig.disableSystemCA ?? false,
    disableNftables: appConfig.disableNftables ?? false,
    safePaths: appConfig.safePaths ?? []
  })
  await prepareProfileDirectory(candidate)
  const filename = path.join(candidate.workDir, `.config-${randomUUID()}.yaml`)
  try {
    await writeFile(filename, candidate.yaml, { mode: 0o600 })
    await execFileAsync(corePath, ['-t', '-f', filename, '-d', candidate.workDir], {
      env,
      timeout: 30_000
    })
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error
    }

    const execError = error as Error & {
      stdout?: string
      stderr?: string
    }
    const output = [execError.stdout, execError.stderr]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n')
    const errorLines = output
      .split('\n')
      .filter((line) => line.includes('level=error'))
      .map((line) => line.split('level=error', 2)[1]?.trim() || line.trim())
    const message = errorLines.join('\n') || output.trim() || error.message
    throw new Error(`Profile Check Failed:\n${message}`)
  } finally {
    await rm(filename, { force: true }).catch(() => {})
  }
}
