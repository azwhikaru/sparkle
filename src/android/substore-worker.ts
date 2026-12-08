/* eslint-disable @typescript-eslint/no-explicit-any */
import { Buffer } from 'buffer'

const scope = globalThis as any
const fetches = new Map<string, (error: unknown, response?: unknown, data?: unknown) => void>()
let sequence = 0
onmessage = async (event: MessageEvent): Promise<void> => {
  if (event.data.fetchId) {
    const cb = fetches.get(event.data.fetchId)
    fetches.delete(event.data.fetchId)
    const result = event.data.result
    cb?.(event.data.error, result ? { status: result.status, statusCode: result.status, headers: result.headers } : undefined, result?.text)
    return
  }
  const cache = event.data.cache ?? {}
  let completed = false
  Object.assign(scope, {
    Buffer,
    $request: event.data.request,
    $environment: { 'sparkle-version': 'android' },
    $persistentStore: {
      read: (key: string) => cache[key] ?? null,
      write: (value: string | null, key: string) => { if (value === null) delete cache[key]; else cache[key] = value; return true }
    },
    $notification: { post: (title: string, subtitle: string, body: string, options?: { url?: string }) => postMessage({ notification: { title, body: [subtitle,body].filter(Boolean).join('\n'), url: options?.url } }) },
    $httpClient: Object.fromEntries(['get','post','put','delete','patch','head','options'].map((method) => [method, (options: any, cb: any) => {
      if (typeof options === 'string') options = { url: options }
      const fetchId = String(++sequence)
      fetches.set(fetchId, cb)
      postMessage({ fetchId, params: { url: options.url, method: method.toUpperCase(), headers: options.headers ?? {}, body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body), timeout: (options.timeout ?? 60) * 1000 } })
    }])),
    $done: (value: any) => {
      if (completed) return
      completed = true
      postMessage({ response: value?.response ?? value ?? { status: 200, body: '' }, cache })
    }
  })
  for (const level of ['log','info','warn','error','debug'] as const) console[level] = () => {}
  const url = URL.createObjectURL(new Blob([event.data.script], { type: 'text/javascript' }))
  try { await import(/* @vite-ignore */ url) }
  catch (error) { scope.$done({ status: 500, body: String(error) }) }
  finally { URL.revokeObjectURL(url) }
}
