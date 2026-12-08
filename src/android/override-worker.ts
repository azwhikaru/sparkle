import { Buffer } from 'buffer'
import { parseYaml, stringifyYaml } from '../main/utils/yaml'

// User scripts run in a disposable worker with no DOM or native Android bridge.
Object.assign(globalThis, {
  Buffer,
  yaml: { parse: parseYaml, stringify: stringifyYaml },
  b64d: (value: string) => Buffer.from(value, 'base64').toString('utf8'),
  b64e: (value: string) => Buffer.from(value).toString('base64')
})

const fetches = new Map<
  string,
  { resolve: (value: Response) => void; reject: (error: Error) => void }
>()
let fetchSequence = 0
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init)
  return new Promise((resolve, reject) => {
    const fetchId = String(++fetchSequence)
    fetches.set(fetchId, { resolve, reject })
    void request
      .text()
      .then((body) =>
        postMessage({
          fetchId,
          params: {
            url: request.url,
            method: request.method,
            headers: Object.fromEntries(request.headers),
            body
          }
        })
      )
  })
}

onmessage = async (event: MessageEvent): Promise<void> => {
  if (event.data.fetchId) {
    const pending = fetches.get(event.data.fetchId)
    fetches.delete(event.data.fetchId)
    if (event.data.error) pending?.reject(new Error(event.data.error))
    else
      pending?.resolve(
        new Response(event.data.result.text, {
          status: event.data.result.status ?? 200,
          headers: event.data.result.headers
        })
      )
    return
  }
  const logs: string[] = ['开始执行脚本']
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    console[level] = (...args: unknown[]) => {
      if (logs.join('').length < 64 * 1024)
        logs.push(
          `[${level}] ${args.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(' ')}`
        )
    }
  let url: string | undefined
  try {
    url = URL.createObjectURL(
      new Blob([event.data.script, '\nexport default main;'], { type: 'text/javascript' })
    )
    const module = await import(/* @vite-ignore */ url)
    const result = await module.default(event.data.profile)
    if (!result || Object.prototype.toString.call(result) !== '[object Object]')
      throw new Error('脚本返回值必须是配置对象')
    logs.push('脚本执行成功')
    postMessage({ profile: result, logs })
  } catch (error) {
    logs.push(String(error))
    postMessage({ error: String(error), logs })
  } finally {
    if (url) URL.revokeObjectURL(url)
  }
}
