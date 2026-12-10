import type { LandingCopy } from "./types";

const koLanding: LandingCopy = {
  workspaceAdmin: "콘솔 열기",
  workspaceUser: "채널 관리",
  heroEyebrow: "자동 라이브 방송 아카이빙",
  heroTitle: "모든 라이브 방송을 자동으로 녹화하고, 단 한 프레임도 놓치지 마세요.",
  heroDescription:
    "TikTok Live 채널을 24/7 모니터링하고, 크리에이터가 방송을 시작하는 즉시 원본 화질로 자동 녹화하세요. 별도의 서버 설정 없이 브라우저에서 바로 시청하고 필요할 때 MP4로 다운로드할 수 있습니다.",
  ctaStartTrial: "7일 무료 체험 시작",
  ctaViewPricing: "요금제 보기",
  ctaSignIn: "로그인",
  stat1Desc: "선명한 원본 화질",
  stat2Title: "시청 & MP4",
  stat2Desc: "온라인 시청 또는 다운로드",
  stat3Desc: "상시 라이브 감지",
  flowAria: "자동 녹화 워크플로우",
  flowTitle: "자동 녹화 흐름",
  flowStatus: "24/7 상시 가동",
  flowMetricFreeTrial: "7일 무료",
  pipelineStages: [
    {
      title: "라이브 감지",
      subtitle: "방송 상태 자동 확인",
      badge: "자동",
      metric: "24/7",
    },
    {
      title: "자동 녹화",
      subtitle: "방송 시작과 동시에 즉시 녹화",
      badge: "녹화",
      metric: "1080p60",
    },
    {
      title: "온라인 재생",
      subtitle: "모바일과 데스크톱에서 매끄러운 스트리밍",
      badge: "시청",
      metric: "모든 기기",
    },
    {
      title: "MP4 다운로드",
      subtitle: "원본 화질의 선명한 영상 내보내기",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "이용 방법",
  howSubtitle: "한 번만 설정하면 자동 모니터링과 아카이빙이 모든 방송을 알아서 기록합니다.",
  steps: [
    {
      title: "모니터링할 채널 추가",
      desc: "핸들을 입력하거나 탐색에서 크리에이터를 선택해 자동 모니터링을 시작하세요.",
    },
    {
      title: "자동 감지 및 녹화",
      desc: "StreamKeeper가 24/7 방송 상태를 확인하고 크리에이터가 라이브를 켜는 즉시 원본 화질로 녹화합니다.",
    },
    {
      title: "온라인 시청 또는 MP4 다운로드",
      desc: "데스크톱과 모바일 브라우저에서 매끄럽게 시청하고, Pro 플랜에서 클릭 한 번으로 MP4 파일을 다운로드하세요.",
    },
  ],
  step3DescNoBilling:
    "데스크톱과 모바일 브라우저에서 매끄럽게 시청하고, 클릭 한 번으로 MP4 파일을 다운로드하세요.",
  capabilitiesTitle: "안정적인 라이브 아카이빙을 위한 설계",
  capabilitiesSubtitle:
    "라이브 감지부터 매끄러운 브라우저 재생과 MP4 다운로드까지 모든 과정이 자동으로 동작합니다.",
  capabilities: [
    {
      title: "원본 1080p60 녹화 품질",
      desc: "방송에서 제공되는 최고 해상도의 영상과 또렷한 음질을 손실 없이 그대로 보존합니다.",
    },
    {
      title: "자동 클라우드 저장",
      desc: "녹화 영상이 채널별로 자동 저장 및 정리됩니다 — 서버 구축이나 복잡한 기술 설정이 필요 없습니다.",
    },
    {
      title: "계정별 프라이빗 워크스페이스",
      desc: "채널과 저장된 영상은 본인 계정에만 안전하게 보관되며, 빠르고 안전한 Google 로그인을 지원합니다.",
    },
    {
      title: "데스크톱과 모바일 최적화",
      desc: "모든 화면과 비디오 플레이어가 스마트폰, 태블릿, 데스크톱의 라이트·다크 모드에 매끄럽게 대응합니다.",
    },
  ],
  pricingTitle: "사용량에 맞는 플랜을 선택하세요",
  pricingSubtitle:
    "모니터링 채널 2개로 7일간 무료 체험하고, 지속적인 녹화와 MP4 다운로드가 필요할 때 언제든 Pro 또는 Studio로 업그레이드하세요.",
  pricingCompare: "모든 기능 비교",
  choosePlan: "{plan} 선택",
  planPreviews: [
    {
      id: "free",
      name: "무료 체험",
      period: "/ 7일",
      summary: "7일 체험 · 채널 2개",
      bullets: [
        "7일간 24/7 원본 화질 자동 녹화",
        "카드 등록 없이 모든 기기에서 매끄러운 온라인 재생",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ 월",
      summary: "채널 10개 + 무제한 MP4 내보내기",
      bullets: ["무제한 MP4 다운로드", "우선 1080p60 녹화 품질"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ 월",
      summary: "채널 35개 + 우선 MP4 대기열",
      bullets: ["에이전시 및 편집팀에 최적화", "Pro의 모든 기능과 우선 지원 제공"],
    },
  ],
  freeCtaEyebrow: "7일 무료 이용 · 카드 등록 불필요",
  freeCtaTitle: "오늘 바로 자동 라이브 녹화를 시작하세요",
  freeCtaDesc:
    "Google로 로그인해 7일간 2개 채널을 24/7 자동 모니터링하고, 브라우저에서 매끄럽게 시청하며 원본 화질 MP4 영상을 다운로드하세요.",
};

export default koLanding;
