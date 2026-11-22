import { writeFile } from 'node:fs/promises'
import startWorker from './override-worker?nodeWorker'
import { overridePath } from '../utils/dirs'

type OverrideMessage = { profile: MihomoConfig } | { error: string } | { log: string }

export async function runOverrideScript(
  profile: MihomoConfig,
  script: string,
  item: OverrideItem
): Promise<MihomoConfig> {
  const logs = ['[info] 开始执行脚本\n']
  try {
    const worker = startWorker({
      workerData: { script, profile },
      resourceLimits: { maxOldGenerationSizeMb: 128 }
    })
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await new Promise<MihomoConfig>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('覆写脚本执行超时')), 10_000)
        worker.on('message', (message: OverrideMessage) => {
          if ('log' in message) logs.push(message.log)
          else if ('error' in message) reject(new Error(message.error))
          else resolve(message.profile)
        })
        worker.once('error', reject)
        worker.once('exit', (code) => reject(new Error(`覆写脚本提前退出 (${code})`)))
      })
      logs.push('[info] 脚本执行成功\n')
      return result
    } finally {
      clearTimeout(timer)
      await worker.terminate().catch(() => {})
    }
  } catch (error) {
    logs.push(`[exception] 脚本执行失败：${error}\n`)
    throw new Error(`覆写脚本「${item.name || item.id}」执行失败：${error}`, { cause: error })
  } finally {
    await writeFile(overridePath(item.id, 'log'), logs.join(''), 'utf-8').catch(() => {})
  }
}
