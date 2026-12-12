import type { PrivacyLegalCopy } from "../types";

const zhTWPrivacy: PrivacyLegalCopy = {
  title: "隱私權政策",
  lead: "StreamKeeper 僅收集必要的帳號資訊，妥善保護您的登入工作階段，並確保每位使用者的資料保持私密。",
  highlights: [
    {
      title: "安全工作階段",
      desc: "Google 登入工作階段經過安全加密，不會在您的瀏覽器中儲存密碼或敏感憑證。",
    },
    {
      title: "依帳號私密隔離",
      desc: "監控的頻道與錄製影片依帳號嚴格隔離。",
    },
    {
      title: "絕不販售資料",
      desc: "僅使用基本身分資訊（電子郵件、姓名、大頭貼）以維持您的帳號運作。",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "適用範圍與收集資料",
      title: "適用範圍與我們收集的資訊",
      intro:
        "本隱私權政策適用於在越南境外存取 StreamKeeper 且符合資格的國際訪客與使用者。本服務不在越南提供，亦不會在知情的情況下收集位於越南境內使用者的個人資料。我們僅收集為確保平台安全運作所絕對必要的基本個人資料（絕不收集敏感個人資料或行為廣告側寫）：",
      bulletGoogle:
        "Google 帳號個人資料：用於建立與識別您帳號的電子郵件地址、顯示名稱及個人大頭貼。",
      bulletActivity:
        "工作區活動紀錄：與您帳號關聯的監控直播頻道、錄製偏好設定、擷取紀錄以及錄製影片。",
      bulletBilling:
        "帳單訂單紀錄：當您發起方案升級時的付款訂單編號、所選方案等級、計費週期及交易參考編號。StreamKeeper 絕不收集或儲存信用卡卡號、CVV 安全碼或銀行密碼。",
      bulletTech: "基本技術日誌：用於防止濫用與排除故障的 IP 位址、瀏覽器類型及存取診斷資訊。",
    },
    dataUsage: {
      shortTitle: "資料使用方式",
      title: "我們如何使用收集到的資訊",
      intro: "收集到的資訊僅嚴格用於提供並保護本服務：",
      bulletAuthBilling: "安全驗證登入工作階段，並套用您的訂閱方案額度（免費試用、Pro、Studio）。",
      bulletAuthNoBilling: "安全驗證登入工作階段，並套用您的帳號使用額度。",
      bulletCore:
        "為您設定的頻道監測開播狀態、錄製直播內容、提供線上影片播放，並產生 MP4 下載檔案。",
      bulletBillingVerify: "準確核驗並啟用有效的方案升級訂單，防止重複交易。",
      bulletProtect: "保護系統基礎架構免受自動化垃圾請求與未經授權的存取。",
    },
    sessionIsolation: {
      shortTitle: "工作階段與隔離",
      title: "工作階段安全性與帳號隱私",
      paragraphs: [
        "當您透過 Google 登入時，您的工作階段將透過由伺服器端管理的加密安全 Cookie 進行保護。",
        "瀏覽器本機儲存空間中不會保存任何密碼或敏感憑證，將帳號外洩風險降至最低。",
        "監控的頻道與儲存的錄製影片嚴格限定於您的帳號範圍內，且影片播放連結會自動過期，以防止未經授權的分享。",
        "平台管理員僅在提供技術支援或執行有效的 DMCA／法規遵循要求時，以唯讀模式檢視工作區頻道或錄製影片，且每次存取皆會留下稽核紀錄以確保問責性。",
      ],
    },
    thirdParties: {
      shortTitle: "第三方處理機構",
      title: "必要的基礎架構服務供應商",
      intro:
        "StreamKeeper 絕不基於廣告目的販售、出租或交易您的個人資訊。資料僅會流經維持服務運作所必需的基礎架構：",
      bulletGoogle: "Google Identity Services：在您選擇登入時驗證您的 Google 帳號身分。",
      bulletNetwork:
        "歐盟與全球雲端安全基礎架構：主要帳號與應用程式伺服器託管於法國（歐盟），並透過 Cloudflare 的全球邊緣網路以 TLS 與 AES-256-GCM 加密進行保護及傳遞。",
      bulletAds:
        "沙盒隔離廣告與贊助合作夥伴：為在無付費訂閱的情況下維持 StreamKeeper 免費，部分工作區頁面可能顯示獨立沙盒隔離的橫幅廣告。廣告預設採用無 Cookie 內容投放且無法存取您的帳號工作階段，您可隨時於「帳號 → 隱私與我的資料」變更廣告 Cookie 偏好。",
      bulletPayment: "付款核驗合作夥伴（升級方案時）：僅接收確認升級所需的訂單編號與交易金額。",
    },
    retention: {
      shortTitle: "保留期間與清理",
      title: "錄製影片保留與自動清理機制",
      paragraphs: [
        "封存的錄製影片將依平台現行保留政策（預設 7 天）儲存於受管雲端儲存空間中。過期的暫時性 MP4 匯出檔案、超過保留期限的錄製影片，以及已到期且不活躍的免費試用帳號（到期滿 30 天後）將自動清除。",
        "當您刪除某段錄製影片、移除某個頻道，或透過「帳號 → 隱私權與我的資料」刪除帳號時，您的個人資料與所有權關聯將立即移除；一旦不再有任何帳號參照該檔案，底層儲存檔案將被永久刪除。",
      ],
    },
    userRights: {
      shortTitle: "您的權利與 DMCA",
      title: "您的權利與下架請求（DMCA）",
      intro: "您始終保有對 StreamKeeper 帳號資料的控制權：",
      bulletInspectBilling:
        "直接在網頁應用程式中檢視您目前的方案權益、頻道額度使用情形及近期的升級訂單。",
      bulletInspectNoBilling: "直接在網頁應用程式中檢視您目前的試用狀態及頻道額度使用情形。",
      bulletManage: "隨時新增、暫停或刪除與您帳號關聯的監控頻道與錄製影片。",
      bulletDelete:
        "透過「帳號 → 隱私權與我的資料」下載個人資料的 JSON 副本、編輯顯示名稱，或撤回同意並立即永久刪除帳號。提交予管理員的請求將於 2 個工作天內回覆確認。",
      bulletDmca: "提交載明特定頻道或錄製影片連結的版權下架（DMCA）通知，以便我們迅速審查並移除。",
    },
    policyUpdates: {
      shortTitle: "更新與聯絡",
      title: "政策更新與管理員聯絡方式",
      paragraphs: [
        "隨著新功能推出或服務持續改善，本隱私權政策可能會不定期更新。現行有效版本將始終公佈於本頁面。",
        "若有任何隱私權疑問、完整帳號刪除要求或版權下架通知，請直接聯繫 StreamKeeper 平台管理員。",
      ],
    },
  },
  relatedTitleBilling: "瀏覽服務條款與方案定價",
  relatedTitleNoBilling: "瀏覽服務條款",
  relatedDescBilling: "檢閱合理使用規範、內容所有權規則及可選訂閱方案。",
  relatedDescNoBilling: "檢閱合理使用規範、試用額度及內容所有權規則。",
};

export default zhTWPrivacy;
