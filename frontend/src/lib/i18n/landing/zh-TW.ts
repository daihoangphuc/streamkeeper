import type { LandingCopy } from "./types";

const zhTWLanding: LandingCopy = {
  workspaceAdmin: "開啟控制台",
  workspaceUser: "管理追蹤頻道",
  heroEyebrow: "自動化直播存檔",
  heroTitle: "自動錄製每一場直播，不漏掉任何一幀畫面。",
  heroDescription:
    "24/7 全天候監控 TikTok Live 頻道，創作者一開播即自動以原始畫質錄製，在瀏覽器中即可流暢回看，隨時下載 MP4 影片 — 完全免架設伺服器。",
  ctaStartTrial: "開始 7 天免費試用",
  ctaViewPricing: "查看方案價格",
  ctaSignIn: "登入",
  stat1Desc: "清晰原始畫質",
  stat2Title: "線上看 & MP4",
  stat2Desc: "線上回看或下載保存",
  stat3Desc: "全天候開播偵測",
  flowAria: "自動錄影工作流程",
  flowTitle: "自動錄製流程",
  flowStatus: "24/7 持續運作",
  flowMetricFreeTrial: "7 天免費",
  pipelineStages: [
    {
      title: "開播偵測",
      subtitle: "自動檢查頻道開播狀態",
      badge: "自動",
      metric: "24/7",
    },
    {
      title: "自動錄製",
      subtitle: "直播一開始即刻啟動錄製",
      badge: "錄製",
      metric: "1080p60",
    },
    {
      title: "線上播放",
      subtitle: "手機與電腦皆能流暢串流觀看",
      badge: "觀看",
      metric: "跨裝置",
    },
    {
      title: "MP4 下載",
      subtitle: "匯出原始高畫質清晰影片",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "運作方式",
  howSubtitle: "只需設定一次，後續監控與存檔全自動完成每一場直播。",
  steps: [
    {
      title: "新增監控頻道",
      desc: "輸入帳號名稱或從「探索」挑選創作者，立即啟動自動監控。",
    },
    {
      title: "自動偵測並錄製",
      desc: "StreamKeeper 24/7 追蹤開播狀態，創作者一上線即以原始畫質自動開始錄製。",
    },
    {
      title: "線上觀看或下載 MP4",
      desc: "在電腦或手機瀏覽器中流暢播放，升級 Pro 即可一鍵下載 MP4 影片。",
    },
  ],
  step3DescNoBilling: "在電腦或手機瀏覽器中流暢播放，並可一鍵下載 MP4 影片。",
  capabilitiesTitle: "專為穩定直播存檔而生",
  capabilitiesSubtitle: "從開播偵測到瀏覽器流暢播放與 MP4 下載，每個環節全自動運行。",
  capabilities: [
    {
      title: "原始 1080p60 擷取畫質",
      desc: "直接保留直播來源最高可用解析度與清晰音質，細節完整呈現。",
    },
    {
      title: "自動雲端儲存",
      desc: "錄製影片依頻道自動保存與分類整理 — 無需自備伺服器或繁瑣技術設定。",
    },
    {
      title: "獨立隱私帳號空間",
      desc: "追蹤頻道與保存的影片僅限您的帳號專屬存取，透過 Google 快速安全登入。",
    },
    {
      title: "專為電腦與手機打造",
      desc: "所有介面與影片播放器皆完美適配手機、平板與桌機，支援淺色與深色模式。",
    },
  ],
  pricingTitle: "選擇符合您需求的方案",
  pricingSubtitle:
    "免費試用 7 天（可監控 2 個頻道），隨時升級 Pro 或 Studio 方案，享有持續錄製與 MP4 下載。",
  pricingCompare: "比較所有方案功能",
  choosePlan: "選擇 {plan}",
  planPreviews: [
    {
      id: "free",
      name: "免費試用",
      period: "/ 7 天",
      summary: "7 天試用 · 2 個頻道",
      bullets: ["7 天內 24/7 原始畫質自動錄製", "跨裝置流暢線上播放，免綁信用卡"],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ 月",
      summary: "10 個頻道 + 無限量 MP4 匯出",
      bullets: ["無限量 MP4 影片下載", "優先享有 1080p60 錄製畫質"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ 月",
      summary: "35 個頻道 + 優先 MP4 匯出佇列",
      bullets: ["專為代理商與剪輯團隊打造", "包含所有 Pro 功能與優先技術支援"],
    },
  ],
  freeCtaEyebrow: "7 天免費體驗 · 免綁信用卡",
  freeCtaTitle: "立即展開自動化直播錄製",
  freeCtaDesc:
    "使用 Google 帳號登入，即可免費享有 7 天 2 個頻道 24/7 自動監控，在瀏覽器流暢觀看並下載原始畫質 MP4 影片。",
};

export default zhTWLanding;
