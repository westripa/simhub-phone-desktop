import type { CredentialMap, CredentialVault } from '../credential-vault'
import {
  loadAccounts,
  saveAccounts,
  upsertAccountList,
  type SavedAccounts,
} from '../profile'
import {
  accountDisplayNumber,
  accountKey,
  accountTransportKey,
  hasAccountCredential,
  normalizeAccountGroup,
  normalizeNumber,
  validateAccount,
  type Account,
  type Connection,
  type Emit,
  type Event,
  type Transport,
} from '../types'
import { DemoPhone } from './demo'

const CONNECT_CONCURRENCY = 6

export interface AccountSlot {
  key: string
  account: Account
  status: Connection
  message: string
}

export interface PoolSnapshot {
  mode: 'demo' | 'sip'
  accounts: AccountSlot[]
  defaultKey: string
}

interface PoolEntry {
  key: string
  transportKey: string
  account: Account
  status: Connection
  message: string
  transport: Transport
}

interface SharedTransport {
  key: string
  transport: Transport
  members: Set<string>
  status: Connection
  message: string
  refAccount: Account
}

function sameTransportCredential(a: Account, b: Account): boolean {
  return (
    a.server === b.server
    && a.domain === b.domain
    && a.username === b.username
    && (a.authorizationUsername ?? '') === (b.authorizationUsername ?? '')
    && (a.ha1 ?? '') === (b.ha1 ?? '')
    && a.password === b.password
    && (a.realm ?? '') === (b.realm ?? '')
  )
}

function normalizePhoneMatch(value?: string): string {
  return (value ?? '').trim().replace(/^\+/, '')
}

function canonicalPhoneDigits(value?: string): string {
  const compact = (value ?? '').trim().replace(/[\s\-()]+/g, '')
  const m = /^\+?(\d{7,15})$/.exec(compact)
  return m ? m[1] : ''
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (!items.length) return
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]
      await worker(item)
    }
  })
  await Promise.allSettled(runners)
}

export interface AccountPoolDeps {
  createSip: (
    emit: Emit,
    isBusy: () => boolean,
    shouldAcceptInbound?: (ownNumber?: string) => boolean,
  ) => Transport
  createDemo?: (emit: Emit) => Transport
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  credentialVault?: CredentialVault
}

const emptySnapshot: PoolSnapshot = { mode: 'demo', accounts: [], defaultKey: '' }

export class AccountPool {
  private entries = new Map<string, PoolEntry>()
  private transports = new Map<string, SharedTransport>()
  private order: string[] = []
  private defaultKey = ''
  private mode: 'demo' | 'sip' = 'demo'
  private demoEntry?: PoolEntry
  private activeCallKey: string | null = null
  private generation = 0
  private lastConnection: { status: Connection; message: string } = { status: 'offline', message: '' }
  private vaultWriteChain: Promise<void> = Promise.resolve()

  constructor(
    private onEvent: Emit,
    private onSnapshot: (snapshot: PoolSnapshot) => void,
    private deps: AccountPoolDeps,
  ) {}

  hydrateSaved(saved?: SavedAccounts): PoolSnapshot {
    const loaded = saved ?? loadAccounts(this.deps.storage)
    this.transports.clear()
    if (!loaded.accounts.length) {
      this.mode = 'demo'
      this.entries.clear()
      this.order = []
      this.defaultKey = ''
      const snap = { ...emptySnapshot }
      this.onSnapshot(snap)
      return snap
    }
    this.mode = 'sip'
    this.entries.clear()
    this.order = []
    for (const acc of loaded.accounts) {
      const k = accountKey(acc)
      this.entries.set(k, this.makeSipEntry(acc, k))
      this.order.push(k)
    }
    this.defaultKey = this.entries.has(loaded.activeKey) ? loaded.activeKey : (this.order[0] ?? '')
    return this.emitSnapshot()
  }

  snapshot(): PoolSnapshot {
    return {
      mode: this.mode,
      defaultKey: this.defaultKey,
      accounts: this.order
        .map(k => this.entries.get(k))
        .filter((e): e is PoolEntry => Boolean(e))
        .map(e => ({ key: e.key, account: e.account, status: e.status, message: e.message })),
    }
  }

  private emitSnapshot(): PoolSnapshot {
    const snap = this.snapshot()
    this.onSnapshot(snap)
    return snap
  }

  private getOrCreateSharedTransport(account: Account, entryKey: string): SharedTransport {
    const tKey = accountTransportKey(account)
    const existing = this.transports.get(tKey)
    if (existing) {
      existing.members.add(entryKey)
      existing.refAccount = account
      return existing
    }
    const created: SharedTransport = {
      key: tKey,
      transport: this.deps.createSip(
        event => this.handleTransportEvent(tKey, event),
        () => this.activeCallKey !== null,
        ownNumber => this.resolveInboundMemberByOwnNumber(tKey, ownNumber) !== null,
      ),
      members: new Set([entryKey]),
      status: 'offline',
      message: '',
      refAccount: account,
    }
    this.transports.set(tKey, created)
    return created
  }

  private makeSipEntry(account: Account, key: string): PoolEntry {
    const shared = this.getOrCreateSharedTransport(account, key)
    return {
      key,
      transportKey: shared.key,
      account,
      status: shared.status,
      message: shared.message,
      transport: shared.transport,
    }
  }

  private resolveInboundMemberByOwnNumber(transportKey: string, rawOwnNumber?: string): string | null {
    const shared = this.transports.get(transportKey)
    if (!shared || shared.members.size === 0) return null
    const activeMembers: PoolEntry[] = []
    for (const memberKey of shared.members) {
      const entry = this.entries.get(memberKey)
      if (entry) activeMembers.push(entry)
    }
    if (activeMembers.length === 0) return null
    const rawOwn = rawOwnNumber?.trim() ?? ''
    if (rawOwn) {
      const normalizedOwn = normalizePhoneMatch(rawOwn)
      const canonicalOwn = canonicalPhoneDigits(rawOwn)
      for (const entry of activeMembers) {
        const num = entry.account.phoneNumber?.trim()
        if (num && (num === rawOwn || normalizePhoneMatch(num) === normalizedOwn)) {
          return entry.key
        }
        if (canonicalOwn) {
          const accCanonical = canonicalPhoneDigits(entry.account.phoneNumber || entry.account.username)
          if (accCanonical && accCanonical === canonicalOwn) {
            return entry.key
          }
        }
      }
      // Multiplexed device transports share one SIP account across multiple DIDs:
      // never ring for a cleared or unbound X-SimHub-Own-Number.
      if (activeMembers.some(e => e.account.multiplex)) {
        return null
      }
      if (canonicalOwn && activeMembers.some(e => canonicalPhoneDigits(e.account.phoneNumber || e.account.username) !== '')) {
        return null
      }
    }
    return activeMembers[0].key
  }

  private resolveInboundMember(shared: SharedTransport, event: Extract<Event, { type: 'call' }>): string | null {
    if (event.call.accountKey && shared.members.has(event.call.accountKey) && this.entries.has(event.call.accountKey)) {
      return event.call.accountKey
    }
    return this.resolveInboundMemberByOwnNumber(shared.key, event.call.ownNumber)
  }

  private handleTransportEvent(transportKey: string, event: Event) {
    if (this.mode !== 'sip') return
    const shared = this.transports.get(transportKey)
    if (!shared) return

    switch (event.type) {
      case 'connection': {
        shared.status = event.status
        shared.message = event.message ?? ''
        for (const memberKey of shared.members) {
          const entry = this.entries.get(memberKey)
          if (entry) {
            entry.status = shared.status
            entry.message = shared.message
          }
        }
        this.emitAggregateConnection()
        this.emitSnapshot()
        return
      }
      case 'call': {
        const matchedKey = this.resolveInboundMember(shared, event)
        if (!matchedKey) return
        if (this.activeCallKey && this.activeCallKey !== matchedKey) return
        this.activeCallKey = matchedKey
        this.onEvent({
          type: 'call',
          call: {
            ...event.call,
            accountKey: matchedKey,
          },
        })
        return
      }
      case 'end': {
        if (this.activeCallKey && shared.members.has(this.activeCallKey)) {
          this.activeCallKey = null
        }
        this.onEvent(event)
        return
      }
      case 'mute':
      case 'hold':
      case 'clear-history': {
        if (this.activeCallKey && shared.members.has(this.activeCallKey)) {
          this.onEvent(event)
        }
        return
      }
      case 'message': {
        this.onEvent(event)
        return
      }
    }
  }

  private handleSlotEvent(slotKey: string, event: Event) {
    if (this.mode === 'demo' && slotKey !== 'demo') return
    if (this.mode === 'sip' && slotKey === 'demo') return
    const entry = slotKey === 'demo' ? this.demoEntry : this.entries.get(slotKey)
    if (!entry) return

    switch (event.type) {
      case 'connection': {
        entry.status = event.status
        entry.message = event.message ?? ''
        this.emitAggregateConnection()
        this.emitSnapshot()
        return
      }
      case 'call': {
        if (this.activeCallKey && this.activeCallKey !== slotKey) return
        this.activeCallKey = slotKey
        this.onEvent({
          type: 'call',
          call: {
            ...event.call,
            accountKey: event.call.accountKey ?? slotKey,
          },
        })
        return
      }
      case 'end': {
        if (this.activeCallKey === slotKey) {
          this.activeCallKey = null
        }
        this.onEvent(event)
        return
      }
      case 'mute':
      case 'hold':
      case 'clear-history': {
        if (this.activeCallKey === slotKey || slotKey === 'demo') {
          this.onEvent(event)
        }
        return
      }
      case 'message': {
        this.onEvent(event)
        return
      }
    }
  }

  private emitAggregateConnection() {
    if (this.mode === 'demo') {
      const status = this.demoEntry?.status ?? 'offline'
      const message = this.demoEntry?.message ?? ''
      if (this.lastConnection.status !== status || this.lastConnection.message !== message) {
        this.lastConnection = { status, message }
        this.onEvent({ type: 'connection', status, message })
      }
      return
    }
    const slots = this.order.map(k => this.entries.get(k)).filter((e): e is PoolEntry => Boolean(e))
    let status: Connection = 'offline'
    let message = ''
    if (slots.some(s => s.status === 'registered')) {
      status = 'registered'
    } else if (slots.some(s => s.status === 'connecting')) {
      status = 'connecting'
    } else {
      const errSlot = slots.find(s => s.status === 'error')
      if (errSlot) {
        status = 'error'
        message = errSlot.message
      }
    }
    if (this.lastConnection.status !== status || this.lastConnection.message !== message) {
      this.lastConnection = { status, message }
      this.onEvent({ type: 'connection', status, message })
    }
  }

  private persistSipAccounts() {
    const accounts = this.order
      .map(k => this.entries.get(k)?.account)
      .filter((a): a is Account => Boolean(a))
    saveAccounts(accounts, this.defaultKey, this.deps.storage)
  }

  private persistCredentials(): Promise<void> {
    const vault = this.deps.credentialVault
    if (!vault) return Promise.resolve()
    const map: CredentialMap = {}
    for (const key of this.order) {
      const acc = this.entries.get(key)?.account
      if (!acc || acc.mode !== 'sip' || !acc.remember) continue
      const ha1 = acc.ha1?.trim().toLowerCase()
      const password = acc.password
      const iceServers = acc.iceServers?.some(s => Boolean(s.username || s.credential))
        ? acc.iceServers
        : undefined
      if (!ha1 && !password && !iceServers) continue
      map[key] = {
        ...(ha1 ? { ha1 } : {}),
        ...(password ? { password } : {}),
        ...(iceServers ? { iceServers } : {}),
      }
    }
    this.vaultWriteChain = this.vaultWriteChain
      .then(() => vault.save(map))
      .catch(() => {})
    return this.vaultWriteChain
  }

  async restoreCredentialsAndConnect(credentials: CredentialMap) {
    if (this.mode !== 'sip' || this.entries.size === 0) return
    const current = this.generation
    const toConnect = new Map<string, SharedTransport>()

    for (const key of this.order) {
      const entry = this.entries.get(key)
      if (!entry) continue
      const cred = credentials[key] ?? credentials[entry.transportKey]
      if (!cred) continue
      const hasTurnCred = entry.account.iceServers?.some(s => Boolean(s.username || s.credential))
      const merged: Account = {
        ...entry.account,
        ...(!entry.account.ha1 && cred.ha1 ? { ha1: cred.ha1 } : {}),
        ...(!entry.account.password && cred.password ? { password: cred.password } : {}),
        ...(!hasTurnCred && cred.iceServers ? { iceServers: cred.iceServers } : {}),
      }
      entry.account = merged
      const shared = this.transports.get(entry.transportKey)
      if (shared) {
        if (!hasAccountCredential(shared.refAccount) && hasAccountCredential(merged)) {
          shared.refAccount = merged
        }
        if (shared.status === 'offline' && hasAccountCredential(shared.refAccount)) {
          toConnect.set(shared.key, shared)
        }
      }
    }

    if (toConnect.size === 0) {
      this.emitSnapshot()
      return
    }
    for (const shared of toConnect.values()) {
      shared.status = 'connecting'
      shared.message = ''
      for (const memberKey of shared.members) {
        const member = this.entries.get(memberKey)
        if (member) {
          member.status = 'connecting'
          member.message = ''
        }
      }
    }
    this.emitAggregateConnection()
    this.emitSnapshot()

    await runWithConcurrency([...toConnect.values()], CONNECT_CONCURRENCY, async shared => {
      if (this.generation !== current) return
      await shared.transport.connect(shared.refAccount)
    })
  }

  reconnectOffline() {
    if (this.mode !== 'sip') return
    for (const shared of this.transports.values()) {
      if (shared.status === 'error' || shared.status === 'connecting') {
        shared.transport.nudgeReconnect?.()
      }
    }
  }

  async connectDemo() {
    const current = ++this.generation
    await this.disconnectAllSip()
    if (this.generation !== current) return
    this.mode = 'demo'
    if (this.demoEntry) {
      await this.demoEntry.transport.disconnect().catch(() => {})
    }
    const createDemo = this.deps.createDemo ?? (emit => new DemoPhone(emit))
    const demoAccount: Account = { mode: 'demo', server: '', domain: '', username: '', password: '' }
    this.demoEntry = {
      key: 'demo',
      transportKey: 'demo',
      account: demoAccount,
      status: 'connecting',
      message: '',
      transport: createDemo(ev => this.handleSlotEvent('demo', ev)),
    }
    this.emitAggregateConnection()
    this.emitSnapshot()
    await this.demoEntry.transport.connect(demoAccount)
  }

  async upsertAndConnect(accounts: Account[], selectKey?: string) {
    if (!accounts.length) throw new Error('请至少提供一个 SIP 账号。')
    for (const acc of accounts) {
      validateAccount(acc, true)
    }
    const current = ++this.generation
    if (this.mode === 'demo' && this.demoEntry) {
      await this.demoEntry.transport.disconnect().catch(() => {})
      this.demoEntry = undefined
    }
    if (this.generation !== current) return
    this.mode = 'sip'

    const merged = upsertAccountList(
      this.order.map(k => this.entries.get(k)?.account).filter((a): a is Account => Boolean(a)),
      accounts,
    )
    const incomingKeys = new Set(accounts.map(a => accountKey(a)))
    const transportsToConnect = new Map<string, SharedTransport>()
    const disconnectedTransportKeys = new Set<string>()

    for (const acc of merged) {
      const k = accountKey(acc)
      const existing = this.entries.get(k)
      if (!existing) {
        const prevShared = this.transports.get(accountTransportKey(acc))
        const alreadyOnline = Boolean(
          prevShared
          && (prevShared.status === 'registered' || prevShared.status === 'connecting')
          && sameTransportCredential(prevShared.refAccount, acc),
        )
        const entry = this.makeSipEntry(acc, k)
        this.entries.set(k, entry)
        this.order.push(k)
        const shared = this.transports.get(entry.transportKey)!
        if (!alreadyOnline) {
          transportsToConnect.set(shared.key, shared)
        }
      } else if (incomingKeys.has(k)) {
        const tKey = existing.transportKey
        const shared = this.transports.get(tKey)
        const alreadyOnlineSameCred = Boolean(
          shared
          && (shared.status === 'registered' || shared.status === 'connecting')
          && sameTransportCredential(shared.refAccount, acc)
          && !transportsToConnect.has(tKey)
          && !disconnectedTransportKeys.has(tKey),
        )
        if (!alreadyOnlineSameCred && shared && !disconnectedTransportKeys.has(tKey)) {
          disconnectedTransportKeys.add(tKey)
          if (shared.status === 'registered' || shared.status === 'connecting') {
            await shared.transport.disconnect().catch(() => {})
            shared.status = 'offline'
            shared.message = ''
          }
        }
        const entry = this.makeSipEntry(acc, k)
        this.entries.set(k, entry)
        const nextShared = this.transports.get(entry.transportKey)!
        if (!alreadyOnlineSameCred) {
          transportsToConnect.set(nextShared.key, nextShared)
        }
      }
    }

    if (this.generation !== current) return
    if (selectKey && this.entries.has(selectKey)) {
      this.defaultKey = selectKey
    } else if (!this.defaultKey || !this.entries.has(this.defaultKey)) {
      this.defaultKey = accountKey(accounts[0])
    }
    this.persistSipAccounts()
    void this.persistCredentials()
    for (const shared of transportsToConnect.values()) {
      shared.status = 'connecting'
      shared.message = ''
      for (const memberKey of shared.members) {
        const entry = this.entries.get(memberKey)
        if (entry) {
          entry.status = 'connecting'
          entry.message = ''
        }
      }
    }
    this.emitAggregateConnection()
    this.emitSnapshot()

    await runWithConcurrency([...transportsToConnect.values()], CONNECT_CONCURRENCY, async shared => {
      if (this.generation !== current) return
      await shared.transport.connect(shared.refAccount)
    })
  }

  async configureAccount(account: Account) {
    validateAccount(account, false)
    if (account.mode === 'demo') return
    const k = accountKey(account)
    if (this.mode === 'demo' && this.demoEntry) {
      await this.demoEntry.transport.disconnect().catch(() => {})
      this.demoEntry = undefined
    }
    this.mode = 'sip'
    const existing = this.entries.get(k)
    const preserved: Account = hasAccountCredential(account)
      ? account
      : {
          ...account,
          password: existing?.account.password ?? '',
          ha1: existing?.account.ha1,
          iceServers: account.iceServers ?? existing?.account.iceServers,
        }
    if (existing) {
      if (this.activeCallKey === k) {
        this.onEvent({ type: 'message', message: '该号码正在通话中，暂不能修改。' })
        return
      }
      const shared = this.transports.get(existing.transportKey)
      await existing.transport.disconnect().catch(() => {})
      if (shared) {
        shared.status = 'offline'
        shared.message = ''
        shared.refAccount = preserved
        for (const memberKey of shared.members) {
          const member = this.entries.get(memberKey)
          if (member) {
            member.status = 'offline'
            member.message = ''
          }
        }
      }
      existing.account = preserved
      existing.status = 'offline'
      existing.message = ''
    } else {
      this.entries.set(k, this.makeSipEntry(preserved, k))
      this.order.push(k)
    }
    if (!this.defaultKey || !this.entries.has(this.defaultKey)) {
      this.defaultKey = k
    }
    this.persistSipAccounts()
    await this.persistCredentials()
    this.emitAggregateConnection()
    this.emitSnapshot()
  }

  async connectAccount(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    if (!hasAccountCredential(entry.account)) {
      throw new Error('该号码未保存内存凭据，请编辑填写密码或重新导入 HA1 配网。')
    }
    this.mode = 'sip'
    const shared = this.transports.get(entry.transportKey)
    if (shared) {
      shared.refAccount = entry.account
      shared.status = 'connecting'
      shared.message = ''
      for (const memberKey of shared.members) {
        const member = this.entries.get(memberKey)
        if (member) {
          member.status = 'connecting'
          member.message = ''
        }
      }
    } else {
      entry.status = 'connecting'
      entry.message = ''
    }
    this.emitAggregateConnection()
    this.emitSnapshot()
    await entry.transport.connect(entry.account)
  }

  async disconnectAccount(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    const shared = this.transports.get(entry.transportKey)
    await entry.transport.disconnect().catch(() => {})
    if (shared) {
      shared.status = 'offline'
      shared.message = ''
      for (const memberKey of shared.members) {
        if (this.activeCallKey === memberKey) {
          this.activeCallKey = null
        }
        const member = this.entries.get(memberKey)
        if (member) {
          member.status = 'offline'
          member.message = ''
        }
      }
    } else if (this.activeCallKey === key) {
      this.activeCallKey = null
    }
    entry.status = 'offline'
    entry.message = ''
    this.emitAggregateConnection()
    this.emitSnapshot()
  }

  async disconnectAll() {
    ++this.generation
    if (this.mode === 'demo' && this.demoEntry) {
      await this.demoEntry.transport.disconnect().catch(() => {})
      this.demoEntry.status = 'offline'
      this.demoEntry.message = ''
      if (this.activeCallKey === 'demo') this.activeCallKey = null
      this.emitAggregateConnection()
      this.emitSnapshot()
      return
    }
    await this.disconnectAllSip()
    this.emitAggregateConnection()
    this.emitSnapshot()
  }

  private async disconnectAllSip() {
    const uniqueTransports = [...this.transports.values()]
    await Promise.allSettled(uniqueTransports.map(s => s.transport.disconnect()))
    for (const shared of uniqueTransports) {
      shared.status = 'offline'
      shared.message = ''
    }
    for (const key of this.order) {
      const entry = this.entries.get(key)
      if (!entry) continue
      entry.status = 'offline'
      entry.message = ''
    }
    this.activeCallKey = null
  }

  async removeAccount(key: string): Promise<boolean> {
    if (this.activeCallKey === key) {
      this.onEvent({ type: 'message', message: '该号码正在通话中，请先结束通话再移除。' })
      return false
    }
    const entry = this.entries.get(key)
    if (!entry) return true
    const shared = this.transports.get(entry.transportKey)
    if (shared) {
      shared.members.delete(key)
      if (shared.members.size === 0) {
        await shared.transport.disconnect().catch(() => {})
        this.transports.delete(shared.key)
      }
    } else {
      await entry.transport.disconnect().catch(() => {})
    }
    this.entries.delete(key)
    this.order = this.order.filter(item => item !== key)
    if (this.defaultKey === key) {
      this.defaultKey = this.order[0] ?? ''
    }
    this.persistSipAccounts()
    await this.persistCredentials()
    this.emitAggregateConnection()
    this.emitSnapshot()
    return true
  }

  setDefaultAccount(key: string) {
    if (!this.entries.has(key)) return
    this.defaultKey = key
    this.persistSipAccounts()
    this.emitSnapshot()
  }

  updateAccountMeta(key: string, meta: { label?: string; group?: string }) {
    const entry = this.entries.get(key)
    if (!entry) return
    const nextLabel = meta.label !== undefined ? (meta.label.trim() || undefined) : entry.account.label
    const nextGroup = meta.group !== undefined
      ? (meta.group.trim() ? normalizeAccountGroup(meta.group) : undefined)
      : entry.account.group
    entry.account = {
      ...entry.account,
      label: nextLabel,
      group: nextGroup,
    }
    this.persistSipAccounts()
    this.emitSnapshot()
  }

  private activeTransport(): Transport | null {
    if (this.mode === 'demo') return this.demoEntry?.transport ?? null
    if (this.activeCallKey) {
      return this.entries.get(this.activeCallKey)?.transport ?? null
    }
    return this.entries.get(this.defaultKey)?.transport ?? null
  }

  async dial(number: string, targetKey?: string) {
    if (this.activeCallKey) return
    const normalized = normalizeNumber(number)
    if (this.mode === 'demo') {
      if (this.demoEntry?.status !== 'registered') return
      await this.demoEntry.transport.dial(normalized)
      return
    }
    const key = targetKey && this.entries.has(targetKey) ? targetKey : this.defaultKey
    let entry = key ? this.entries.get(key) : undefined
    if (!entry || entry.status !== 'registered') {
      entry = this.order.map(k => this.entries.get(k)).find(e => e?.status === 'registered')
    }
    if (!entry) {
      this.onEvent({ type: 'message', message: '当前没有已注册的 SIP 号码可用于呼出。' })
      return
    }
    await entry.transport.dial(normalized, {
      ownNumber: accountDisplayNumber(entry.account),
      fromNumber: entry.account.phoneNumber?.trim() || undefined,
      accountKey: entry.key,
    })
  }

  async answer() {
    await this.activeTransport()?.answer()
  }

  async hangup() {
    await this.activeTransport()?.hangup()
  }

  mute(muted: boolean) {
    this.activeTransport()?.mute(muted)
  }

  async setHold(held: boolean) {
    await this.activeTransport()?.setHold?.(held)
  }

  async sendDtmf(digit: string) {
    await this.activeTransport()?.sendDtmf?.(digit)
  }

  incoming() {
    if (this.mode === 'demo') {
      this.demoEntry?.transport.incoming?.()
    }
  }
}
