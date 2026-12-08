import { sha256 } from 'js-sha256'

// Keep desktop-generated landing proxy names identical in the Android build.
export function createHash(algorithm: string) {
  if (algorithm !== 'sha256') throw new Error(`Unsupported hash: ${algorithm}`)
  const hash = sha256.create()
  return {
    update(value: string | Uint8Array) {
      hash.update(value)
      return this
    },
    digest(encoding: string) {
      if (encoding !== 'hex') throw new Error(`Unsupported encoding: ${encoding}`)
      return hash.hex()
    }
  }
}
