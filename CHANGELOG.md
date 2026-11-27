# 更新记录

> 2026-11-25 起重新开始记录（历史已清空）。

## 0.6.0 — 2026-11-25

- 徽章数据源不再按时间回落：徽章永远显示「本轮」，超过 24 小时标注「N 天前」；只有本轮缺失才显示「当前场景」并标注「（粘性）」
- 注入侧保持 24 小时回落（新会话隔天注入主线场景比注入昨天的插曲更合理）；判定第 3 档粘性(7 天)不变
- parseStatus 拆出徽章字段（badgeScene / badgeSource / badgeFresh / badgeUpdatedAt），注入口径不变；client.js 徽章渲染年龄/来源标记；locale 补 age / stickyMark 文案
- 协议与文档同步：AGENTS 片段「判定后写本轮」、README 中英文机制速览、DETAIL 数据源、体检.py 警告口径
- 测试 69/69（snapshot 36 + settings 15 + wire 9 + routes 9）
