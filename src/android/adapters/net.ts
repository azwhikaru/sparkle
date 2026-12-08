import { ipVersion } from 'is-ip'
export const isIP = (value: string): number => ipVersion(value) ?? 0
