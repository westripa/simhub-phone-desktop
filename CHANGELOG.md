# 更新日志 (Changelog)

本文件记录 **SimHub Phone（桌面端）** 的重要变更，遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 约定与 [发版规范](AGENTS.md)。

## [Unreleased]

### 新增与优化
- **设备多路复用（`device` 模式）与批量配网**：支持单条 SIP/WSS 通道承载同一设备下的多个外显号码，按 `X-SimHub-Own-Number` 精确路由呼入与 `X-SimHub-From-Number` 指定外呼主叫
- **桌面端凭据保险箱（`src-tauri/src/vault.rs`）**：Windows 走 DPAPI、macOS/Linux 走受限权限本地认证加密，应用重启自动回连且不落明文密钥，移除账号时同步清理
- **来电风险预警与 AI 转接标识**：支持展示网关下发的 `X-SimHub-Risk-Level` / `X-SimHub-Risk-Tag` 风险标签与 AI 转人工提示
- **短信工作台视图**：新增左侧短信入口、实时 SSE 订阅与验证码提取（按网关短信通道开通情况使用）
- **国内免翻墙更新镜像支持**：支持在构建时注入国内更新镜像源并自动回退 GitHub Releases，兼容已有 Tauri 签名自动更新

### 修复
- **拦截已清理或未绑定号码的幽灵来电**：收到呼入 `INVITE` 时在 `SipPhone` / `AccountPool` 严格校验 `X-SimHub-Own-Number` 是否命中本机已绑定号码，未命中时直接静默返回 `480 Temporarily Unavailable`，不响铃且不影响同号码其他设备接听
- **断线重连与托盘退出加固**：修复托盘退出监听在异常路径下的泄漏风险，优化瞬时 403/断网后的指数退避自动恢复

## [v0.2.0] - 2026-11-26

### 新增与修复
- 集成 Tauri 应用内签名自动更新流程与安装包校验构建
- 增加 WebRTC ICE 候选保护并完善桌面端多平台构建发布流水线

## [v0.1.0] - 2026-11-25

### 新增
- SimHub Phone 桌面端初始公开版本（React 19 + TypeScript + Tauri）
- 支持标准 SIP over WebSocket + WebRTC、配网链接/配置文本解析、音频设备枚举、DTMF 与本地演示模式
