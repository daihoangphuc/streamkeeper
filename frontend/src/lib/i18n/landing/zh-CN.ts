import type { LandingCopy } from "./types";

const zhCNLanding: LandingCopy = {
  workspaceAdmin: "打开控制台",
  workspaceUser: "管理监控频道",
  heroEyebrow: "自动化直播归档",
  heroTitle: "自动录制每一场直播，不错过任何精彩画面。",
  heroDescription:
    "24/7 全天候监控 TikTok Live 频道，主播一开播即自动按原画质录制，支持浏览器直接回看与按需下载 MP4 —— 无需自建服务器。",
  ctaStartTrial: "开启 7 天免费试用",
  ctaViewPricing: "查看价格方案",
  ctaSignIn: "登录",
  stat1Desc: "清晰原画品质",
  stat2Title: "在线观看 & MP4",
  stat2Desc: "支持在线回看或本地下载",
  stat3Desc: "全天候自动开播检测",
  flowAria: "自动录制工作流",
  flowTitle: "自动录制流程",
  flowStatus: "24/7 持续运行",
  flowMetricFreeTrial: "7 天免费",
  pipelineStages: [
    {
      title: "开播检测",
      subtitle: "自动监测频道开播状态",
      badge: "自动",
      metric: "24/7",
    },
    {
      title: "自动录制",
      subtitle: "一旦开播立即开始录制",
      badge: "录制",
      metric: "1080p60",
    },
    {
      title: "在线回看",
      subtitle: "手机与电脑端皆可流畅播放",
      badge: "观看",
      metric: "全设备",
    },
    {
      title: "MP4 下载",
      subtitle: "导出高清原画质视频文件",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "工作原理",
  howSubtitle: "一次配置，全天候自动监控与归档每一场直播。",
  steps: [
    {
      title: "添加监控频道",
      desc: "输入账号 ID 或在「发现」页挑选创作者，即可开启自动监控。",
    },
    {
      title: "自动检测并录制",
      desc: "StreamKeeper 24/7 监测开播状态，主播上线即刻以原画质自动录制。",
    },
    {
      title: "在线观看或下载 MP4",
      desc: "在电脑或手机浏览器中流畅回看，升级 Pro 即可一键下载 MP4 视频。",
    },
  ],
  step3DescNoBilling: "在电脑或手机浏览器中流畅回看，并支持一键下载 MP4 视频。",
  capabilitiesTitle: "专为可靠直播归档打造",
  capabilitiesSubtitle: "从开播检测到流畅播放与 MP4 下载，全流程自动运行。",
  capabilities: [
    {
      title: "原画质 1080p60 录制",
      desc: "直接保留直播源最高可用分辨率与清晰音质，画质零妥协。",
    },
    {
      title: "自动云端存储",
      desc: "录播视频按频道自动保存与整理，零服务器运维与技术配置门槛。",
    },
    {
      title: "账号专属私密空间",
      desc: "监控频道与已保存视频严格归属个人账号，支持快速安全的 Google 登录。",
    },
    {
      title: "桌面与移动端全面适配",
      desc: "界面与播放器完美适配手机、平板和电脑，支持浅色与深色模式。",
    },
  ],
  pricingTitle: "选择契合您规模的方案",
  pricingSubtitle:
    "免费试用 7 天（含 2 个监控频道），随时升级 Pro 或 Studio，畅享持续录制与 MP4 下载。",
  pricingCompare: "对比全部功能",
  choosePlan: "选择 {plan}",
  planPreviews: [
    {
      id: "free",
      name: "免费试用",
      period: "/ 7 天",
      summary: "7 天试用 · 2 个频道",
      bullets: ["7 天内 24/7 原画质自动录制", "全设备流畅在线播放，无需绑定银行卡"],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ 月",
      summary: "10 个频道 + 无限量 MP4 导出",
      bullets: ["无限量下载 MP4 视频", "优先保障 1080p60 原画录制质量"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ 月",
      summary: "35 个频道 + 优先 MP4 导出队列",
      bullets: ["专为机构与剪辑团队打造", "包含 Pro 全部权益与专属优先支持"],
    },
  ],
  freeCtaEyebrow: "7 天免费体验 · 无需绑卡",
  freeCtaTitle: "立即开启自动化直播录制",
  freeCtaDesc:
    "使用 Google 账号登录，免费体验 7 天 2 个频道 24/7 自动监控、浏览器流畅回看及原画质 MP4 视频下载。",
};

export default zhCNLanding;
