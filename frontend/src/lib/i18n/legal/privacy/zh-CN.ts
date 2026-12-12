import type { PrivacyLegalCopy } from "../types";

const zhCNPrivacy: PrivacyLegalCopy = {
  title: "隐私政策",
  lead: "StreamKeeper 仅收集必要的账户信息，严格保护您的登录会话，并确保每位用户的数据私密安全。",
  highlights: [
    {
      title: "安全会话",
      desc: "Google 登录会话经过安全加密，不会在您的浏览器中存储密码或敏感令牌。",
    },
    {
      title: "按账户私有隔离",
      desc: "所监控的频道和录制内容按账户严格隔离。",
    },
    {
      title: "绝不出售数据",
      desc: "仅使用基本身份信息（电子邮箱、姓名、头像）来运行和维护您的账户。",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "适用范围与收集的信息",
      title: "适用范围与我们收集的信息",
      intro:
        "本隐私政策适用于在越南境外访问 StreamKeeper 且符合条件的国际访客与用户。本服务不在越南提供，亦不会在知情的情况下收集位于越南境内用户的个人数据。我们仅收集为安全运行平台所严格必需的基本个人数据（绝不收集敏感个人数据或行为广告画像）：",
      bulletGoogle: "Google 账户资料：用于创建和识别您账户的电子邮箱地址、显示名称及头像。",
      bulletActivity:
        "工作区活动记录：与您账户关联的监控直播频道、录制偏好设置、采集历史及录制文件。",
      bulletBilling:
        "账单订单记录：当您发起套餐升级时的支付订单号、所选套餐等级、计费周期及交易参考号。StreamKeeper 绝不会收集或存储信用卡号、CVV 安全码或银行密码。",
      bulletTech: "基础技术日志：用于防范滥用和排查故障的 IP 地址、浏览器类型及访问诊断信息。",
    },
    dataUsage: {
      shortTitle: "数据使用方式",
      title: "我们如何使用所收集的信息",
      intro: "所收集的信息仅严格用于提供和保护本服务：",
      bulletAuthBilling: "安全验证登录会话，并应用您的订阅额度限制（免费试用、Pro、Studio）。",
      bulletAuthNoBilling: "安全验证登录会话，并应用您的账户使用配额。",
      bulletCore: "为您配置的频道监测开播状态、录制直播内容、提供在线回放，并生成 MP4 下载文件。",
      bulletBillingVerify: "准确核验并激活有效的套餐升级订单，防止重复交易。",
      bulletProtect: "保护系统基础设施免受自动化垃圾请求和未经授权的访问。",
    },
    sessionIsolation: {
      shortTitle: "会话安全与数据隔离",
      title: "会话安全与账户隐私保护",
      paragraphs: [
        "当您使用 Google 登录时，您的会话将通过服务器端管理的加密安全 Cookie 进行保护。",
        "我们不会在浏览器本地存储中保存任何密码或敏感凭据，从而最大限度降低账户泄露风险。",
        "所监控的频道和已保存的录制内容严格限定在您的账户范围内，视频回放链接会自动过期，以防止未经授权的分享。",
        "平台管理员仅在提供技术支持或执行有效的 DMCA/合规请求时，以只读模式查看工作区频道或录制内容，且每次访问均会记录日志以确保审计可追溯。",
      ],
    },
    thirdParties: {
      shortTitle: "第三方处理方",
      title: "必要的基础设施服务提供商",
      intro:
        "StreamKeeper 绝不会出于广告目的出售、出租或交易您的个人信息。数据仅通过运行服务所必需的基础设施进行传输：",
      bulletGoogle: "Google Identity Services：在您选择登录时验证您的 Google 账户身份。",
      bulletNetwork:
        "欧盟及全球云安全基础设施：主要账户与应用服务器托管于法国（欧盟），并通过 Cloudflare 的全球边缘网络进行保护与分发，采用 TLS 和 AES-256-GCM 加密。",
      bulletAds:
        "沙盒化广告与赞助合作伙伴：为在无付费订阅的情况下保持 StreamKeeper 免费，部分工作区页面可能展示独立沙盒隔离的横幅广告。广告默认采用无 Cookie 的上下文投放且无法访问您的账户会话，您可随时在「账户 → 隐私与我的数据」中更改广告 Cookie 偏好。",
      bulletPayment: "支付核验合作伙伴（仅在升级时）：仅接收确认升级所需的订单号和交易金额。",
    },
    retention: {
      shortTitle: "保留期限与自动清理",
      title: "录制内容保留与自动清理",
      paragraphs: [
        "归档的录制内容按照平台现行的保留策略（默认 7 天）存储在托管云存储中。过期的临时 MP4 导出文件、超过保留期限的录制内容以及已过期且不活跃的免费试用账户（过期满 30 天后）将被自动清除。",
        "当您删除某条录制内容、移除某个频道，或通过「账户 → 隐私与我的数据」删除账户时，您的个人数据和所有权关联会立即移除；一旦不再有任何账户引用该文件，底层存储文件将被永久删除。",
      ],
    },
    userRights: {
      shortTitle: "您的权利与 DMCA",
      title: "您的权利与下架请求（DMCA）",
      intro: "您始终掌控自己在 StreamKeeper 上的账户数据：",
      bulletInspectBilling:
        "直接在网页应用中查看您当前的套餐权益、频道配额使用情况以及近期的升级订单。",
      bulletInspectNoBilling: "直接在网页应用中查看您当前的试用状态和频道配额使用情况。",
      bulletManage: "随时添加、暂停或删除与您账户关联的监控频道和录制内容。",
      bulletDelete:
        "通过「账户 → 隐私与我的数据」随时下载您的个人数据 JSON 副本、编辑显示名称，或撤回同意并立即永久删除账户。向管理员提交的请求将在 2 个工作日内予以回复确认。",
      bulletDmca: "提交附带具体频道或录制链接的版权下架（DMCA）通知，以便及时审核和移除。",
    },
    policyUpdates: {
      shortTitle: "更新与联系",
      title: "政策更新与管理员联系",
      paragraphs: [
        "随着新功能或服务改进的推出，本隐私政策可能会定期更新。当前生效的版本将始终发布在此处。",
        "如有隐私咨询、完整账户删除请求或版权下架通知，请直接联系 StreamKeeper 平台管理员。",
      ],
    },
  },
  relatedTitleBilling: "查看服务条款与定价",
  relatedTitleNoBilling: "查看服务条款",
  relatedDescBilling: "了解合理使用准则、内容所有权规则及可选订阅方案。",
  relatedDescNoBilling: "了解合理使用准则、试用配额及内容所有权规则。",
};

export default zhCNPrivacy;
