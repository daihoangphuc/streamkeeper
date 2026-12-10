import type { TermsLegalCopy } from "../types";

const zhTwTerms: TermsLegalCopy = {
  title: "服務條款",
  leadBilling: "清楚說明 StreamKeeper 的服務範圍、著作權責任及各方案權益。",
  leadNoBilling: "清楚說明 StreamKeeper 的服務範圍、著作權責任及合理使用限額。",
  highlights: {
    personal: {
      title: "個人與創作者備份",
      desc: "自動封存公開直播內容，支援個人收藏與創作者工作流程。",
    },
    limitsBilling: {
      title: "清楚的方案限額",
      desc: "頻道配額、7 天免費試用天數與 MP4 匯出權限皆依方案等級明確適用。",
    },
    limitsNoBilling: {
      title: "清楚的使用限額",
      desc: "2 個頻道配額與 7 天免費試用期有助於為所有使用者維持穩定的自動錄製品質。",
    },
    copyright: {
      title: "尊重著作權",
      desc: "使用者須自行確保對所封存直播內容享有合法權利。",
    },
  },
  sections: {
    scope: {
      shortTitle: "服務範圍與同意",
      title: "條款同意與服務範圍",
      paragraphs: [
        "當您建立帳號、登入或使用 StreamKeeper 的任何功能時，即表示您同意受本服務條款之約束。",
        "StreamKeeper 針對公開可存取的直播提供自動開播監測、錄製、線上串流播放與 MP4 下載工具，以支援個人備份及創作者內容封存工作流程。",
      ],
    },
    accountSecurity: {
      shortTitle: "帳號安全",
      title: "帳號與安全責任",
      intro: "您須對自己帳號下所發生的一切活動負責：",
      bullets: [
        "不得將私人影片播放連結或有效登入工作階段分享予未經授權的第三方。",
        "不得以自動化方式大量建立帳號，以規避 7 天免費試用限制或濫用共用錄製容量。",
        "如懷疑您的帳號遭到未經授權的存取，請立即通知管理員。",
      ],
    },
    userResponsibility: {
      shortTitle: "著作權與 DMCA",
      title: "內容責任與著作權（DMCA）",
      paragraphs: [
        "您對所追蹤的頻道以及已封存錄影影片的使用方式負完全責任。StreamKeeper 僅作為依使用者指定運作的自動封存工具。",
        "您不得利用本服務在違反著作權法、平台規範或適用法規的情況下複製、散布或商業化內容。",
        "接獲有效的 DMCA 下架通知後，管理員得於不另行通知的情況下停用頻道監測並移除受影響的錄影檔案。",
      ],
    },
    plansBilling: {
      shortTitleBilling: "方案與計費",
      shortTitleNoBilling: "配額與權限",
      titleBilling: "方案、配額與計費",
      titleNoBilling: "使用配額與試用期間",
      introBilling: "訂閱限額與收費標準均透明公開於我們的定價頁面：",
      introNoBilling: "為維持共用基礎架構上自動直播錄製的穩定性，每個帳號均適用明確的使用限額：",
      bulletsBilling: [
        "7 天免費試用（$0 / 7 天）：前 7 天內最多可監測 2 個頻道並支援瀏覽器線上播放；不含 MP4 下載。",
        "Pro（$5.99/月）：最多可監測 10 個頻道、不限次數 MP4 下載，以及優先 1080p60 原始畫質錄製。",
        "Studio（$14.99/月）：最多可監測 35 個頻道（穩定性上限），並包含所有 Pro 功能、優先匯出佇列與優先支援。",
        "全球結帳：USD 付款與稅務發票均由 Polar.sh（記錄商／Merchant of Record）安全處理。付款經確認驗證後，方案權益將自動啟用。",
        "到期與續訂：當 7 天免費試用或付費方案到期或遭撤銷時，自動頻道錄製將自動暫停，現有影片於保留期間內仍可線上觀看。隨時續訂或升級即可恢復錄製。",
      ],
      bulletsNoBilling: [
        "7 天免費體驗：新帳號於初始 7 天期間內可自動監測最多 2 個頻道、於瀏覽器中線上觀看影片並匯出 MP4 檔案。",
        "7 天期滿後：為節省伺服器容量，自動頻道監測與新的 MP4 匯出功能將自動暫停，現有影片於保留期間內仍可線上觀看。",
        "未來更新：日後如推出其他方案等級或擴充配額，將於生效前清楚公告說明。",
      ],
    },
    fairUse: {
      shortTitle: "合理使用與限制",
      title: "合理使用與服務保護",
      intro: "為確保所有使用者的錄製服務穩定可靠，StreamKeeper 實施下列合理使用防護措施：",
      bullets: [
        "合理的請求頻率限制，以及每位使用者最多同時持有 5 筆未逾期之待付款訂單上限。",
        "禁止任何阻斷服務攻擊、弱點掃描、匯出功能濫用或偽造付款確認之行為。",
        "於尖峰負載時段，MP4 匯出工作可能會依公平佇列順序排程處理。",
      ],
      bulletsNoBilling: [
        "合理的請求頻率限制，以確保所有使用者的自動錄製穩定可靠。",
        "禁止任何阻斷服務攻擊、弱點掃描或自動化匯出濫用之行為。",
        "於尖峰負載時段，MP4 匯出工作可能會依公平佇列順序排程處理。",
      ],
    },
    availability: {
      shortTitle: "可用性與免責",
      title: "服務可用性與免責聲明",
      paragraphs: [
        "本服務係依「現狀」（as-is）提供。雖然我們運作備援錄製伺服器並搭配自動重試機制以盡力提高可靠度，但若上游串流平台變更通訊協定或發生服務中斷，我們無法保證錄製全程不間斷。",
        "於法律允許的最大範圍內，StreamKeeper 對於因漏錄直播片段或排程保留期清理所導致之間接損害不負賠償責任。",
      ],
    },
    enforcement: {
      shortTitle: "執行與更新",
      title: "條款執行與修訂更新",
      paragraphs: [
        "對於重大違反本服務條款、偽造帳務交易或危及平台穩定性的帳號，管理員保留暫停、限制或終止該帳號之權利。",
        "本服務條款得定期修訂，以反映新功能或營運規則。持續使用 StreamKeeper 即表示您同意並接受最新公布之版本。",
      ],
      paragraphsNoBilling: [
        "對於重大違反本服務條款、濫用共用錄製容量或危及平台穩定性的帳號，管理員保留暫停、限制或終止該帳號之權利。",
        "本服務條款得定期修訂，以反映新功能或營運規則。若涉及重大資料處理變更，我們將請求您重新給予明確同意。",
      ],
    },
  },
  relatedTitleBilling: "隱私權與方案",
  relatedTitleNoBilling: "了解您的隱私權保護",
  relatedDescBilling:
    "了解 StreamKeeper 如何保護您的工作階段，並比較 7 天免費試用、Pro 與 Studio 方案。",
  relatedDescNoBilling: "了解 StreamKeeper 如何保護您的登入工作階段，並確保各帳號資料彼此隔離。",
};

export default zhTwTerms;
