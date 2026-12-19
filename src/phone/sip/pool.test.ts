import { describe, expect, test } from 'bun:test'
import type { CredentialMap, CredentialVault } from '../credential-vault'
import { accountKey, initialState, reducePhone, type Account, type Emit, type PhoneState, type Transport } from '../types'
import { AccountPool, type PoolSnapshot } from './pool'

class FakeMultiTransport implements Transport {
  static instances = new Map<string, FakeMultiTransport>()
  static createdCount = 0
  static activeConnects = 0
  static maxInFlightConnects = 0
  static connectDelayMs = 0
  connectCount = 0
  disconnectCount = 0
  nudgeCount = 0
  dialed: { number: string; ownNumber?: string }[] = []
  dialMetas: { ownNumber?: string; fromNumber?: string; accountKey?: string }[] = []
  lastCallId = ''
  account?: Account
  constructor(
    private emit: Emit,
    private isBusy: () => boolean,
    private shouldAcceptInbound: (ownNumber?: string) => boolean = () => true,
  ) {
    FakeMultiTransport.createdCount += 1
  }
  async connect(account: Account) {
    this.account = account
    this.connectCount += 1
    FakeMultiTransport.activeConnects += 1
    FakeMultiTransport.maxInFlightConnects = Math.max(
      FakeMultiTransport.maxInFlightConnects,
      FakeMultiTransport.activeConnects,
    )
    if (FakeMultiTransport.connectDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, FakeMultiTransport.connectDelayMs))
    }
    FakeMultiTransport.activeConnects -= 1
    FakeMultiTransport.instances.set(accountKey(account), this)
    this.emit({ type: 'connection', status: 'registered' })
  }
  async disconnect() {
    this.disconnectCount += 1
    this.emit({ type: 'connection', status: 'offline' })
  }
  async dial(number: string, meta?: { lineId?: string; ownNumber?: string; fromNumber?: string; accountKey?: string }) {
    this.dialed.push({ number, ownNumber: meta?.ownNumber })
    this.dialMetas.push({ ...meta })
    this.lastCallId = `call-${this.account?.username}-${number}`
    this.emit({
      type: 'call',
      call: {
        id: this.lastCallId,
        peer: number,
        direction: 'outgoing',
        phase: 'dialing',
        started: Date.now(),
        ownNumber: meta?.ownNumber,
        accountKey: meta?.accountKey,
      },
    })
  }
  async answer() {}
  async hangup() {
    if (!this.account) return
    const last = this.dialed[this.dialed.length - 1]
    this.emit({
      type: 'end',
      id: this.lastCallId || `call-${this.account.username}-${last?.number ?? 'x'}`,
      outcome: 'completed',
      at: Date.now(),
    })
  }
  mute() {}
  nudgeReconnect() {
    this.nudgeCount += 1
  }
  emitError(message: string) {
    this.emit({ type: 'connection', status: 'error', message })
  }
  canAcceptIncoming(): boolean {
    return !this.isBusy()
  }
  triggerIncoming(peer: string, ownNumber?: string) {
    if (!this.shouldAcceptInbound(ownNumber)) return false
    if (this.isBusy()) return false
    this.lastCallId = `in-${this.account?.username}-${peer}`
    this.emit({
      type: 'call',
      call: {
        id: this.lastCallId,
        peer,
        direction: 'incoming',
        phase: 'incoming',
        started: Date.now(),
        ownNumber: ownNumber ?? this.account?.username,
      },
    })
    return true
  }
}

const makeAccount = (username: string, ha1 = '8a4f2c9012e34b567890abcdef123456'): Account => ({
  mode: 'sip',
  server: 'wss://pbx.example.local/sip',
  domain: 'webrtc.local',
  username,
  password: '',
  ha1,
  remember: true,
})

function setupPool(options?: {
  store?: Map<string, string>
  vaultData?: CredentialMap
}) {
  FakeMultiTransport.instances.clear()
  FakeMultiTransport.createdCount = 0
  FakeMultiTransport.activeConnects = 0
  FakeMultiTransport.maxInFlightConnects = 0
  FakeMultiTransport.connectDelayMs = 0
  let state: PhoneState = initialState
  let snap: PoolSnapshot = { mode: 'demo', accounts: [], defaultKey: '' }
  const store = options?.store ?? new Map<string, string>()
  let savedVault: CredentialMap = options?.vaultData ? { ...options.vaultData } : {}
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }
  const credentialVault: CredentialVault = {
    async load() { return { ...savedVault } },
    async save(creds) { savedVault = { ...creds } },
    async clear() { savedVault = {} },
  }
  const pool = new AccountPool(
    event => { state = reducePhone(state, event) },
    s => { snap = s },
    {
      createSip: (emit, isBusy, shouldAcceptInbound) => new FakeMultiTransport(emit, isBusy, shouldAcceptInbound),
      storage,
      credentialVault,
    },
  )
  return {
    pool,
    state: () => state,
    snap: () => snap,
    store,
    vault: () => savedVault,
  }
}

describe('多账号连接池与单路占麦互斥', () => {
  test('支持批量叠加导入并在新增号段时保持已有账号在线不重连', async () => {
    const f = setupPool()
    const acc1 = makeAccount('+15550000001')
    const acc2 = makeAccount('+15550000002')
    await f.pool.upsertAndConnect([acc1, acc2])
    expect(f.snap().accounts.map(a => a.key)).toEqual([
      '+15550000001@webrtc.local',
      '+15550000002@webrtc.local',
    ])
    expect(f.snap().accounts.every(a => a.status === 'registered')).toBe(true)

    const t1Before = FakeMultiTransport.instances.get('+15550000001@webrtc.local')!
    const t2Before = FakeMultiTransport.instances.get('+15550000002@webrtc.local')!
    expect(t1Before.connectCount).toBe(1)
    expect(t2Before.connectCount).toBe(1)

    // Add account 3: accounts 1 & 2 stay untouched!
    const acc3 = makeAccount('+15550000003')
    await f.pool.upsertAndConnect([acc3])
    expect(f.snap().accounts).toHaveLength(3)
    expect(t1Before.disconnectCount).toBe(0)
    expect(t2Before.disconnectCount).toBe(0)

    // Re-import account 1 with refreshed HA1: updates in-place without duplicate slot.
    await f.pool.upsertAndConnect([makeAccount('+15550000001', '11112222333344445555666677778888')])
    expect(f.snap().accounts).toHaveLength(3)
    expect(t1Before.disconnectCount).toBe(1)
    expect(t2Before.disconnectCount).toBe(0)
  })

  test('支持切换默认出局主叫号，并在通话期间阻止第二路来电占用麦克风', async () => {
    const f = setupPool()
    await f.pool.upsertAndConnect([makeAccount('+15550000001'), makeAccount('+15550000002')])

    f.pool.setDefaultAccount('+15550000002@webrtc.local')
    await f.pool.dial('9201')
    const t1 = FakeMultiTransport.instances.get('+15550000001@webrtc.local')!
    const t2 = FakeMultiTransport.instances.get('+15550000002@webrtc.local')!
    expect(t2.dialed).toEqual([{ number: '9201', ownNumber: '+15550000002' }])
    expect(f.state().call?.accountKey).toBe('+15550000002@webrtc.local')

    // Removing the account in call is refused; removing idle account 1 succeeds.
    expect(await f.pool.removeAccount('+15550000002@webrtc.local')).toBe(false)
    expect(t1.triggerIncoming('13800138000')).toBe(false)

    await f.pool.hangup()
    expect(f.state().call).toBeNull()
    expect(t1.triggerIncoming('13800138000')).toBe(true)
    expect(f.state().call?.ownNumber).toBe('+15550000001')

    await f.pool.hangup()
    expect(await f.pool.removeAccount('+15550000001@webrtc.local')).toBe(true)
    expect(f.snap().accounts.map(a => a.key)).toEqual(['+15550000002@webrtc.local'])
  })

  test('可在不断线的情况下在线更新号码备注和所属号码组', async () => {
    const f = setupPool()
    await f.pool.upsertAndConnect([makeAccount('+15550000001')])
    const t1 = FakeMultiTransport.instances.get('+15550000001@webrtc.local')!
    f.pool.updateAccountMeta('+15550000001@webrtc.local', { label: '前台客服', group: '值班组' })
    expect(f.snap().accounts[0].account.label).toBe('前台客服')
    expect(f.snap().accounts[0].account.group).toBe('值班组')
    expect(t1.disconnectCount).toBe(0)
  })

  test('多客户端登录账号呼出时优先使用绑定的 phoneNumber 作为 ownNumber', async () => {
    const f = setupPool()
    const multiClient: Account = {
      ...makeAccount('c_device_101'),
      phoneNumber: '+15550000101',
    }
    await f.pool.upsertAndConnect([multiClient])
    await f.pool.dial('9201')
    const t = FakeMultiTransport.instances.get('c_device_101@webrtc.local')!
    expect(t.dialed).toEqual([{ number: '9201', ownNumber: '+15550000101' }])
    expect(f.state().call?.ownNumber).toBe('+15550000101')
  })

  test('device 多路复用号码共享 1 条传输、按 ownNumber 路由来电且限制并发连接数 <= 6', async () => {
    const f = setupPool()
    const devA: Account = { ...makeAccount('d_dev01'), phoneNumber: '+15550001001', multiplex: true }
    const devB: Account = { ...makeAccount('d_dev01'), phoneNumber: '+15550001002', multiplex: true }
    await f.pool.upsertAndConnect([devA, devB])

    expect(FakeMultiTransport.createdCount).toBe(1)
    expect(f.snap().accounts).toHaveLength(2)
    expect(f.snap().accounts.every(a => a.status === 'registered')).toBe(true)
    expect(f.snap().accounts.map(a => a.key)).toEqual([
      'd_dev01@webrtc.local#+15550001001',
      'd_dev01@webrtc.local#+15550001002',
    ])

    const sharedTransport = [...FakeMultiTransport.instances.values()][0]
    expect(sharedTransport.connectCount).toBe(1)

    // Outbound on sibling B includes X-SimHub-From-Number candidate & sibling accountKey.
    await f.pool.dial('9202', 'd_dev01@webrtc.local#+15550001002')
    expect(sharedTransport.dialMetas[0]).toEqual({
      ownNumber: '+15550001002',
      fromNumber: '+15550001002',
      accountKey: 'd_dev01@webrtc.local#+15550001002',
    })
    expect(f.state().call?.accountKey).toBe('d_dev01@webrtc.local#+15550001002')
    await f.pool.hangup()

    // Inbound call for 15550001002 (even without +) attributes to sibling B.
    expect(sharedTransport.triggerIncoming('13800138001', '15550001002')).toBe(true)
    expect(f.state().call?.accountKey).toBe('d_dev01@webrtc.local#+15550001002')
    await f.pool.hangup()

    // Removing sibling A keeps shared transport connected for sibling B; removing B disconnects it.
    expect(await f.pool.removeAccount('d_dev01@webrtc.local#+15550001001')).toBe(true)
    expect(sharedTransport.disconnectCount).toBe(0)
    // Ghost call for removed sibling A or unbound sibling C must be rejected while sibling B still rings.
    expect(sharedTransport.triggerIncoming('13800138002', '+15550001001')).toBe(false)
    expect(sharedTransport.triggerIncoming('13800138003', '+15550001099')).toBe(false)
    expect(f.state().call).toBeNull()
    expect(sharedTransport.triggerIncoming('13800138004', '+15550001002')).toBe(true)
    expect(f.state().call?.accountKey).toBe('d_dev01@webrtc.local#+15550001002')
    await f.pool.hangup()
    expect(await f.pool.removeAccount('d_dev01@webrtc.local#+15550001002')).toBe(true)
    expect(sharedTransport.disconnectCount).toBe(1)

    // Distinct transports connect with bounded concurrency <= 6.
    const f2 = setupPool()
    FakeMultiTransport.connectDelayMs = 15
    const distinct = Array.from({ length: 12 }, (_, idx) => makeAccount(`c_batch_${idx + 1}`))
    await f2.pool.upsertAndConnect(distinct)
    expect(FakeMultiTransport.maxInFlightConnects).toBeGreaterThan(1)
    expect(FakeMultiTransport.maxInFlightConnects).toBeLessThanOrEqual(6)
  })

  test('凭据保险箱支持重启自动回连、手动断开保留凭据，移除账号时同步清理保险箱', async () => {
    const f1 = setupPool()
    const acc1: Account = {
      ...makeAccount('+15550003001', '8a4f2c9012e34b567890abcdef123456'),
      iceServers: [{ urls: 'turns:turn.example.invalid:5349', username: 'u', credential: 'secret-turn' }],
    }
    const acc2 = makeAccount('+15550003002', '11112222333344445555666677778888')
    await f1.pool.upsertAndConnect([acc1, acc2])
    await Promise.resolve()

    // localStorage metadata must never leak secrets.
    const rawMeta = [...f1.store.values()].join('\n')
    expect(rawMeta).not.toContain('8a4f2c9012e34b567890abcdef123456')
    expect(rawMeta).not.toContain('secret-turn')
    expect(Object.keys(f1.vault())).toEqual([
      '+15550003001@webrtc.local',
      '+15550003002@webrtc.local',
    ])

    // Simulate desktop app cold restart with the same localStorage + vault.
    const f2 = setupPool({ store: f1.store, vaultData: f1.vault() })
    const hydrated = f2.pool.hydrateSaved()
    expect(hydrated.mode).toBe('sip')
    expect(hydrated.accounts.every(a => a.status === 'offline')).toBe(true)

    await f2.pool.restoreCredentialsAndConnect(f2.vault())
    expect(f2.snap().accounts.every(a => a.status === 'registered')).toBe(true)
    const t1 = FakeMultiTransport.instances.get('+15550003001@webrtc.local')!
    const t2 = FakeMultiTransport.instances.get('+15550003002@webrtc.local')!
    expect(t1.account?.ha1).toBe('8a4f2c9012e34b567890abcdef123456')
    expect(t1.account?.iceServers?.[0]?.credential).toBe('secret-turn')

    // Manual disconnect keeps credential so reconnecting works without re-scanning.
    await f2.pool.disconnectAccount('+15550003001@webrtc.local')
    expect(f2.snap().accounts.find(a => a.key === '+15550003001@webrtc.local')?.status).toBe('offline')

    // reconnectOffline nudges errored transport (acc2) but leaves manually offline acc1 untouched.
    t2.emitError('服务暂时不可用。')
    f2.pool.reconnectOffline()
    expect(t2.nudgeCount).toBe(1)
    expect(t1.nudgeCount).toBe(0)

    await f2.pool.connectAccount('+15550003001@webrtc.local')
    expect(f2.snap().accounts.find(a => a.key === '+15550003001@webrtc.local')?.status).toBe('registered')

    // Removing acc1 prunes it from the vault while keeping acc2.
    expect(await f2.pool.removeAccount('+15550003001@webrtc.local')).toBe(true)
    expect(Object.keys(f2.vault())).toEqual(['+15550003002@webrtc.local'])
  })
})
