import { describe, expect, test } from 'bun:test'
import {
  createSessionCredentialVault,
  createTauriCredentialVault,
  parseCredentialMap,
  type CredentialMap,
} from './credential-vault'

describe('客户端凭据保险箱边界校验与存取', () => {
  test('parseCredentialMap 过滤非法 HA1 与无效 ICE 地址并规范化小写 HA1', () => {
    const parsed = parseCredentialMap({
      'alice@webrtc.local': {
        ha1: '8A4F2C9012E34B567890ABCDEF123456',
        iceServers: [
          { urls: 'turns:turn.example.invalid:5349', username: 'u', credential: 'p' },
          { urls: 'http://evil.invalid' },
        ],
      },
      'bad@webrtc.local': {
        ha1: 'not-a-valid-md5-ha1',
        password: '',
      },
      '': {
        password: 'ignored',
      },
    })
    expect(parsed).toEqual({
      'alice@webrtc.local': {
        ha1: '8a4f2c9012e34b567890abcdef123456',
        iceServers: [
          { urls: 'turns:turn.example.invalid:5349', username: 'u', credential: 'p' },
        ],
      },
    })
  })

  test('浏览器 sessionStorage 保险箱支持读写与清空且损坏数据时安全降级', async () => {
    const backing = new Map<string, string>()
    const storage = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    }
    const vault = createSessionCredentialVault(storage)
    const sample: CredentialMap = {
      'c_1@webrtc.local': { ha1: '8a4f2c9012e34b567890abcdef123456' },
    }
    await vault.save(sample)
    expect(await vault.load()).toEqual(sample)

    backing.set('simhub.phone.session_creds.v1', '{broken')
    expect(await vault.load()).toEqual({})

    await vault.save(sample)
    await vault.save({})
    expect(backing.size).toBe(0)
  })

  test('Tauri 保险箱透传 invoke 命令并在空凭据时调用清理', async () => {
    const calls: { cmd: string; args?: Record<string, unknown> }[] = []
    let stored: unknown = {}
    const vault = createTauriCredentialVault(async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args })
      if (cmd === 'save_sip_credentials') stored = args?.credentials
      if (cmd === 'clear_sip_credentials') stored = {}
      return stored as T
    })
    await vault.save({
      'c_desk@webrtc.local': { ha1: '8A4F2C9012E34B567890ABCDEF123456' },
    })
    expect(calls[0]?.cmd).toBe('save_sip_credentials')
    expect(await vault.load()).toEqual({
      'c_desk@webrtc.local': { ha1: '8a4f2c9012e34b567890abcdef123456' },
    })

    await vault.save({})
    expect(calls[calls.length - 1]?.cmd).toBe('clear_sip_credentials')
    expect(await vault.load()).toEqual({})
  })
})
