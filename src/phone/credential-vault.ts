import { invoke, isTauri } from '@tauri-apps/api/core'

const SESSION_VAULT_KEY = 'simhub.phone.session_creds.v1'
const HA1_PATTERN = /^[a-fA-F0-9]{32}$/
const ICE_URL_PATTERN = /^(stuns?|turns?):/i

export interface AccountCredential {
  ha1?: string
  password?: string
  iceServers?: RTCIceServer[]
}

export type CredentialMap = Record<string, AccountCredential>

export interface CredentialVault {
  load(): Promise<CredentialMap>
  save(credentials: CredentialMap): Promise<void>
  clear(): Promise<void>
}

type SessionStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIceServer(raw: unknown): RTCIceServer | null {
  if (!isRecord(raw)) return null
  const rawUrls = raw.urls
  const candidates = Array.isArray(rawUrls)
    ? rawUrls
    : typeof rawUrls === 'string'
      ? [rawUrls]
      : []
  const urls = candidates
    .filter((item): item is string => typeof item === 'string' && ICE_URL_PATTERN.test(item.trim()))
    .map(item => item.trim())
  if (!urls.length) return null
  const server: RTCIceServer = { urls: urls.length === 1 ? urls[0] : urls }
  if (typeof raw.username === 'string' && raw.username.length > 0) {
    server.username = raw.username
  }
  if (typeof raw.credential === 'string' && raw.credential.length > 0) {
    server.credential = raw.credential
  }
  return server
}

function parseIceServers(raw: unknown): RTCIceServer[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: RTCIceServer[] = []
  for (const item of raw) {
    const parsed = parseIceServer(item)
    if (parsed) out.push(parsed)
  }
  return out.length ? out : undefined
}

function parseAccountCredential(raw: unknown): AccountCredential | null {
  if (!isRecord(raw)) return null
  const ha1Raw = typeof raw.ha1 === 'string' ? raw.ha1.trim().toLowerCase() : ''
  const ha1 = HA1_PATTERN.test(ha1Raw) ? ha1Raw : undefined
  const password = typeof raw.password === 'string' && raw.password.length > 0 ? raw.password : undefined
  const iceServers = parseIceServers(raw.iceServers)
  if (!ha1 && !password && !iceServers) return null
  return {
    ...(ha1 ? { ha1 } : {}),
    ...(password ? { password } : {}),
    ...(iceServers ? { iceServers } : {}),
  }
}

export function parseCredentialMap(raw: unknown): CredentialMap {
  if (!isRecord(raw)) return {}
  const out: CredentialMap = {}
  for (const [key, value] of Object.entries(raw)) {
    const trimmed = key.trim()
    if (!trimmed) continue
    const parsed = parseAccountCredential(value)
    if (parsed) {
      out[trimmed] = parsed
    }
  }
  return out
}

export function createSessionCredentialVault(storage?: SessionStorageLike): CredentialVault {
  const resolveStorage = (): SessionStorageLike | null => {
    if (storage) return storage
    try {
      return typeof globalThis.sessionStorage !== 'undefined' ? globalThis.sessionStorage : null
    } catch {
      return null
    }
  }
  return {
    async load(): Promise<CredentialMap> {
      const target = resolveStorage()
      if (!target) return {}
      try {
        const raw = target.getItem(SESSION_VAULT_KEY)
        if (!raw) return {}
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed) || parsed.version !== 1) return {}
        return parseCredentialMap(parsed.credentials)
      } catch {
        return {}
      }
    },
    async save(credentials: CredentialMap): Promise<void> {
      const target = resolveStorage()
      if (!target) return
      const sanitized = parseCredentialMap(credentials)
      try {
        if (Object.keys(sanitized).length === 0) {
          target.removeItem(SESSION_VAULT_KEY)
          return
        }
        target.setItem(SESSION_VAULT_KEY, JSON.stringify({ version: 1, credentials: sanitized }))
      } catch {
        // Best-effort browser session persistence.
      }
    },
    async clear(): Promise<void> {
      const target = resolveStorage()
      if (!target) return
      try {
        target.removeItem(SESSION_VAULT_KEY)
      } catch {
        // Ignore storage errors.
      }
    },
  }
}

export function createTauriCredentialVault(
  invoker: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> = invoke,
): CredentialVault {
  return {
    async load(): Promise<CredentialMap> {
      try {
        const raw = await invoker<unknown>('load_sip_credentials')
        return parseCredentialMap(raw)
      } catch {
        return {}
      }
    },
    async save(credentials: CredentialMap): Promise<void> {
      const sanitized = parseCredentialMap(credentials)
      if (Object.keys(sanitized).length === 0) {
        await invoker<void>('clear_sip_credentials').catch(() => {})
        return
      }
      await invoker<void>('save_sip_credentials', { credentials: sanitized }).catch(() => {})
    },
    async clear(): Promise<void> {
      await invoker<void>('clear_sip_credentials').catch(() => {})
    },
  }
}

export function createCredentialVault(): CredentialVault {
  if (isTauri()) {
    return createTauriCredentialVault()
  }
  return createSessionCredentialVault()
}
