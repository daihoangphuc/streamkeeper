import type { TermsLegalCopy } from "../types";

const zhCnTerms: TermsLegalCopy = {
  title: "服务条款",
  leadBilling: "明确规范 StreamKeeper 的服务范围、版权责任与各套餐权益。",
  leadNoBilling: "明确规范 StreamKeeper 的服务范围、版权责任与合理使用限额。",
  highlights: {
    personal: {
      title: "个人与创作者备份",
      desc: "自动归档公开直播内容，满足个人收藏与创作者工作流需求。",
    },
    limitsBilling: {
      title: "清晰的套餐限额",
      desc: "频道配额、7 天免费试用时长及 MP4 导出权限均按套餐等级明确划分。",
    },
    limitsNoBilling: {
      title: "清晰的使用限额",
      desc: "2 个频道配额与 7 天免费试用期有助于为所有用户保障稳定的自动录制体验。",
    },
    copyright: {
      title: "尊重版权",
      desc: "用户须自行对其所归档直播内容的合法权利承担责任。",
    },
  },
  sections: {
    scope: {
      shortTitle: "范围与接受",
      title: "条款接受与服务范围",
      paragraphs: [
        "创建账户、登录或使用 StreamKeeper 的任何功能，即表示您同意受本服务条款的约束。",
        "StreamKeeper 针对公开可访问的直播提供自动化播报监测、录制、在线流媒体回放及 MP4 下载工具，以支持个人备份与创作者归档工作流。",
      ],
    },
    accountSecurity: {
      shortTitle: "账户安全",
      title: "账户与安全责任",
      intro: "您应对您账户下发生的所有活动承担责任：",
      bullets: [
        "不得将私密视频播放链接或当前有效会话分享给未经授权的第三方。",
        "不得通过自动化手段批量注册账户，以规避 7 天免费试用限制或滥用共享录制资源。",
        "如怀疑您的账户存在未经授权的访问，请立即通知管理员。",
      ],
    },
    userResponsibility: {
      shortTitle: "版权与 DMCA",
      title: "内容责任与版权（DMCA）",
      paragraphs: [
        "您对自己关注的频道以及已归档录屏的使用方式承担全部责任。StreamKeeper 仅作为按用户选择运行的自动化归档工具。",
        "您不得使用本服务复制、再分发或商业化任何违反版权法、平台规则或适用法律法规的内容。",
        "收到有效的 DMCA 下架通知后，管理员可在不事先通知的情况下停用相关频道监测并移除受影响的录屏文件。",
      ],
    },
    plansBilling: {
      shortTitleBilling: "套餐与计费",
      shortTitleNoBilling: "配额与权限",
      titleBilling: "套餐、配额与计费",
      titleNoBilling: "使用配额与试用期",
      introBilling: "订阅限额与价格均透明公布于我们的定价页面：",
      introNoBilling: "为确保共享基础设施上自动化直播录制的稳定性，每个账户均遵循明确的使用限额：",
      bulletsBilling: [
        "7 天免费试用（$0 / 7 天）：前 7 天内最多可监测 2 个频道并支持浏览器在线回放；不包含 MP4 下载。",
        "Pro（$5.99/月）：最多可监测 10 个频道、不限次 MP4 下载，以及优先 1080p60 原画质录制。",
        "Studio（$14.99/月）：最多可监测 35 个频道（稳定性上限），包含全部 Pro 功能、优先导出队列与优先支持。",
        "全球结账：USD 付款及税务发票均由 Polar.sh（记录商户 / Merchant of Record）安全处理。付款确认通过验证后，套餐权益将自动激活。",
        "到期与续订：当 7 天免费试用或付费套餐到期或被撤销时，自动频道录制将自动暂停，而现有录屏在保留期内仍可在线观看。您可随时续订或升级以恢复录制。",
      ],
      bulletsNoBilling: [
        "7 天免费体验：新账户在初始 7 天窗口期内可自动监测最多 2 个频道、在浏览器中在线观看录屏并导出 MP4 文件。",
        "7 天之后：为节约服务器容量，自动频道监测及新的 MP4 导出将自动暂停，但现有录屏在保留期内仍可在线观看。",
        "后续更新：未来如推出其他套餐等级或扩展配额，我们将在生效前予以明确告知。",
      ],
    },
    fairUse: {
      shortTitle: "合理使用与限制",
      title: "合理使用与服务保护",
      intro: "为保障所有用户的录制可靠性，StreamKeeper 实施以下合理使用保护措施：",
      bullets: [
        "合理的请求频率限制，以及每位用户最多同时保留 5 笔未过期待支付订单的上限。",
        "严禁实施拒绝服务攻击、漏洞扫描、导出滥用或伪造付款确认等行为。",
        "在高峰负载时段，MP4 导出任务可能会按公平队列顺序排队处理。",
      ],
      bulletsNoBilling: [
        "合理的请求频率限制，以保障所有用户的自动录制稳定可靠。",
        "严禁实施拒绝服务攻击、漏洞扫描或自动化导出滥用等行为。",
        "在高峰负载时段，MP4 导出任务可能会按公平队列顺序排队处理。",
      ],
    },
    availability: {
      shortTitle: "可用性与免责",
      title: "服务可用性与免责声明",
      paragraphs: [
        "本服务按“现状”（as-is）提供。尽管我们部署了冗余录制服务器与自动重试机制以最大限度提升可靠性，但如上游直播平台更改协议或发生故障，我们无法保证录制全程不中断。",
        "在法律允许的最大范围内，StreamKeeper 对因漏录部分直播片段或按计划执行保留期清理所引发的间接损失不承担责任。",
      ],
    },
    enforcement: {
      shortTitle: "执行与更新",
      title: "条款执行与修订更新",
      paragraphs: [
        "对于严重违反本条款、伪造计费交易或威胁平台稳定性的账户，管理员保留暂停、限制或终止该账户的权利。",
        "本服务条款可能会定期修订，以反映新增功能或运营规则。继续使用 StreamKeeper 即视为您接受最新公布的版本。",
      ],
      paragraphsNoBilling: [
        "对于严重违反本条款、滥用共享录制容量或威胁平台稳定性的账户，管理员保留暂停、限制或终止该账户的权利。",
        "本服务条款可能会定期修订，以反映新增功能或运营规则。如涉及重大的数据处理变更，我们将重新请求您的明确同意。",
      ],
    },
  },
  relatedTitleBilling: "隐私与套餐",
  relatedTitleNoBilling: "了解您的隐私保护",
  relatedDescBilling:
    "了解 StreamKeeper 如何保护您的登录会话，并对比 7 天免费试用、Pro 与 Studio 套餐。",
  relatedDescNoBilling: "了解 StreamKeeper 如何保护您的登录会话，并确保每个账户的数据彼此隔离。",
};

export default zhCnTerms;
