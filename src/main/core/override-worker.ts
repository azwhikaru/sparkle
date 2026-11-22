import { parentPort, workerData } from 'node:worker_threads'
import vm from 'node:vm'
import { parseYaml, stringifyYaml } from '../utils/yaml'

const { script, profile } = workerData as { script: string; profile: MihomoConfig }
const syncTimeout = 2_000
const logLimit = 64 * 1024
let logSize = 0

function log(level: string, args: unknown[]): void {
  if (logSize >= logLimit) return
  const line = args
    .map((value) => {
      if (typeof value === 'string') return value
      try {
        return JSON.stringify(value)
      } catch {
        return String(value)
      }
    })
    .join(' ')
  const entry = `[${level}] ${line}\n`.slice(0, logLimit - logSize)
  logSize += entry.length
  parentPort?.postMessage({ log: entry })
}

const context = vm.createContext({
  console: Object.freeze({
    log: (...args: unknown[]) => log('log', args),
    info: (...args: unknown[]) => log('info', args),
    error: (...args: unknown[]) => log('error', args),
    debug: (...args: unknown[]) => log('debug', args)
  }),
  fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const timeout = AbortSignal.timeout(8_000)
    return fetch(input, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  },
  yaml: { parse: parseYaml, stringify: stringifyYaml },
  b64d: (value: string) => Buffer.from(value, 'base64').toString('utf-8'),
  b64e: (value: Buffer | string) =>
    (Buffer.isBuffer(value) ? value : Buffer.from(String(value))).toString('base64'),
  Buffer,
  __sparkleProfile: JSON.stringify(profile)
})

async function run(): Promise<void> {
  try {
    vm.runInContext(script, context, { timeout: syncTimeout })
    const result: unknown = await vm.runInContext('main(JSON.parse(__sparkleProfile))', context, {
      timeout: syncTimeout
    })
    if (!result || Object.prototype.toString.call(result) !== '[object Object]') {
      throw new Error('脚本返回值必须是配置对象')
    }
    parentPort?.postMessage({ profile: JSON.parse(JSON.stringify(result)) })
  } catch (error) {
    parentPort?.postMessage({ error: String(error) })
  }
}

void run()
