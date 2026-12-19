import type { Connection, Outcome, Phase, RiskLevel } from './types'

export const connectionLabel: Record<Connection, string> = {
  offline: '未连接',
  connecting: '连接中',
  registered: '已就绪',
  error: '连接异常',
}

export const phaseLabel: Record<Phase, string> = {
  dialing: '正在呼叫',
  ringing: '对方振铃中',
  incoming: '等待接听',
  answering: '正在接听',
  connected: '通话中',
  ending: '正在结束',
}

export const outcomeLabel: Record<Outcome, string> = {
  completed: '已结束',
  cancelled: '已取消',
  rejected: '已拒接',
  missed: '未接来电',
  failed: '未接通',
  unknown: '结果未知',
}

export const directionLabel: Record<'incoming' | 'outgoing', string> = {
  incoming: '呼入',
  outgoing: '呼出',
}

export const riskLevelLabel: Record<RiskLevel, string> = {
  warn: '风险提醒',
  suspect: '疑似骚扰',
  high_risk: '高危预警',
}

const riskTagNames: Record<string, string> = {
  unknown_caller: '陌生来电',
  anonymous_caller: '匿名来电',
  carrier_spam: '运营商标记',
  ai_screen_fallback: '筛号降级',
  spam_marketing: '营销推销',
  spam_detected: '骚扰推销',
  robocall: '机械群呼',
  fraud_suspected: '疑似诈骗',
  silent_probe: '响一声试探',
  pool_sweep: '扫号来电',
  burst_flood: '高频轰炸',
}

export function riskTagLabel(tag?: string): string {
  const clean = tag?.trim()
  if (!clean) return ''
  return riskTagNames[clean] ?? clean
}
