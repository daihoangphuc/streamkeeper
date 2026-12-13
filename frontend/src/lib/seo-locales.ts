/**
 * Single source of truth for 11-language International SEO metadata, clean
 * localized landing URLs, BCP-47 hreflang tags, and visible/JSON-LD FAQ parity.
 *
 * Shared by Cloudflare Worker Edge SEO (`worker-seo.ts`) and React UI (`landing-page.tsx`,
 * `$lang.tsx`) so crawlers and users always receive identical content (zero cloaking).
 */
import type { Lang } from "./i18n-config";

export const DEMO_VIDEO_YOUTUBE_ID = "R9-i7zc4Gxc";
export const DEMO_VIDEO_DURATION_LABEL = "0:41";

export interface SeoFaqItem {
  readonly q: string;
  readonly a: string;
}

export interface SeoLocaleEntry {
  readonly lang: Lang;
  /** Canonical clean URL path (`/` for EN; lowercase `/ja`, `/zh-cn`, etc. for others). */
  readonly path: string;
  /** URL slug without leading slash (`""` for EN; `"ja"`, `"zh-cn"`, etc.). */
  readonly slug: string;
  /** Official BCP-47 hreflang value (Google Search Central compliant). */
  readonly hreflang: string;
  /** Open Graph `og:locale` tag (`en_US`, `ja_JP`, etc.). */
  readonly ogLocale: string;
  readonly dir: "ltr" | "rtl";
  readonly nativeName: string;
  readonly title: string;
  readonly description: string;
  readonly ogImageAlt: string;
  readonly demoVideoHeading: string;
  readonly demoVideoSubtitle: string;
  readonly demoVideoPlayLabel: string;
  readonly demoVideoWatchOnYoutube: string;
  readonly faqHeading: string;
  readonly faqSubtitle: string;
  readonly faqs: readonly SeoFaqItem[];
}

export const SEO_LOCALE_ENTRIES: readonly SeoLocaleEntry[] = [
  {
    lang: "en",
    path: "/",
    slug: "",
    hreflang: "en",
    ogLocale: "en_US",
    dir: "ltr",
    nativeName: "English",
    title: "StreamKeeper — Free 24/7 Automatic Livestream Recorder & MP4 Downloader",
    description:
      "Automatically monitor and record TikTok Live broadcasts 24/7 in original 1080p60 quality. Watch online or export crisp MP4 files 100% free with zero server setup.",
    ogImageAlt: "StreamKeeper — 24/7 Automated 1080p60 Livestream Archiving & Free MP4 Export",
    demoVideoHeading: "See StreamKeeper in action",
    demoVideoSubtitle:
      "Watch a 41-second walkthrough from adding a creator in Discovery to instant 1080p60 playback and 1-click MP4 export.",
    demoVideoPlayLabel: "Play StreamKeeper 41-second product demo video",
    demoVideoWatchOnYoutube: "Watch on YouTube",
    faqHeading: "Frequently Asked Questions",
    faqSubtitle: "Everything you need to know about free 24/7 automated livestream recording.",
    faqs: [
      {
        q: "How does StreamKeeper record livestreams automatically 24/7?",
        a: "Add any supported creator handle to your watchlist once. StreamKeeper checks live status continuously in the cloud and starts recording in original quality the moment they go live — even while your phone or PC is turned off.",
      },
      {
        q: "Is StreamKeeper really 100% free without a credit card?",
        a: "Yes. StreamKeeper is 100% free and ad-supported with zero paid subscriptions or card requirements. Every account includes 7 days of active 24/7 recording for up to 2 channels with MP4 export, renewable for free anytime in the last 3 days.",
      },
      {
        q: "What video quality and download format are supported?",
        a: "Streams are captured in original source quality up to 1080p60 with lossless remuxing. You can stream recordings instantly in your browser or export standard MP4 files compatible with mobile, desktop, and video editors.",
      },
      {
        q: "Do I need to keep my browser open or install software?",
        a: "No. Everything runs 24/7 in the cloud — there is nothing to install on Windows, macOS, iOS, or Android, and recording continues reliably while your devices are offline.",
      },
      {
        q: "Are my monitored channels and saved recordings private?",
        a: "Yes. Your watchlist and archived recordings are isolated inside your private Google-authenticated workspace and are never published publicly or shared with other users.",
      },
      {
        q: "How do I keep my free recording access active after 7 days?",
        a: "Simply sign in during the final 3 days before expiry (or anytime after) and click Renew Free (+7d). Your active access resets to 7 fresh days and automatically resumes any paused channels.",
      },
    ],
  },
  {
    lang: "ja",
    path: "/ja",
    slug: "ja",
    hreflang: "ja",
    ogLocale: "ja_JP",
    dir: "ltr",
    nativeName: "日本語",
    title: "StreamKeeper — 無料24時間ライブ配信自動録画＆1080p60 MP4保存",
    description:
      "TikTok Liveなどのライブ配信をクラウドで24時間自動監視・高画質1080p60録画。アプリ不要・クレカ不要でブラウザ再生やMP4ダウンロードが完全無料。",
    ogImageAlt: "StreamKeeper — 24時間自動ライブ録画・高画質MP4保存（完全無料）",
    demoVideoHeading: "StreamKeeperの動作デモ",
    demoVideoSubtitle:
      "ディスカバリーからのチャンネル追加、1080p60オンライン再生、ワンクリックMP4保存までを41秒でご紹介。",
    demoVideoPlayLabel: "StreamKeeper 41秒のデモ動画を再生",
    demoVideoWatchOnYoutube: "YouTubeで見る",
    faqHeading: "よくある質問（FAQ）",
    faqSubtitle: "完全無料・24時間クラウド自動録画の使い方と仕様について。",
    faqs: [
      {
        q: "PCやスマホの電源を切っていても24時間自動録画されますか？",
        a: "はい。監視したいチャンネルを一度登録すれば、クラウド側で24時間ライブ開始を検知し、配信開始と同時に自動でオリジナル画質録画が始まります。ブラウザを閉じていても問題ありません。",
      },
      {
        q: "クレジットカード不要で本当に完全無料ですか？",
        a: "はい、有料プランやカード登録は一切ありません。広告サポートにより最大2チャンネルの24時間自動録画とMP4書き出しを無料で利用でき、残り3日以内なら何度でも7日間無料延長できます。",
      },
      {
        q: "録画画質とダウンロード形式は？",
        a: "配信元のオリジナル画質（最大1080p60）のまま劣化なく録画します。ブラウザですぐ視聴できるほか、編集ソフトやスマホで再生できる標準MP4ファイルとして書き出せます。",
      },
      {
        q: "ソフトやアプリのインストールは必要ですか？",
        a: "不要です。Windows・Mac・iPhone・Androidすべてのブラウザから利用でき、サーバー構築や専用アプリの設定は必要ありません。",
      },
      {
        q: "登録したチャンネルや録画データ他の人に見られますか？",
        a: "いいえ。登録チャンネルと保存した録画はGoogleログインしたご自身のプライベート空間に完全に隔離され、外部へ公開されることはありません。",
      },
      {
        q: "7日経過後も継続して無料で使う方法は？",
        a: "有効期限の残り3日以内（または期限後）にログインして「無料延長（+7日）」を押すだけで、すぐに7日間延長され一時停止中のチャンネルも自動再開されます。",
      },
    ],
  },
  {
    lang: "ko",
    path: "/ko",
    slug: "ko",
    hreflang: "ko",
    ogLocale: "ko_KR",
    dir: "ltr",
    nativeName: "한국어",
    title: "StreamKeeper — 무료 24시간 라이브 자동 녹화 및 1080p60 MP4 저장",
    description:
      "TikTok Live 방송을 클라우드에서 24시간 자동 감지·원본 1080p60 화질로 녹화하세요. 설치 없이 브라우저 시청과 MP4 다운로드를 100% 무료로 지원합니다.",
    ogImageAlt: "StreamKeeper — 24시간 클라우드 라이브 자동 녹화 및 무료 MP4 저장",
    demoVideoHeading: "StreamKeeper 실제 동작 데모",
    demoVideoSubtitle:
      "디스커버리에서 크리에이터 추가부터 1080p60 웹 재생과 원클릭 MP4 저장까지 41초 만에 확인해 보세요.",
    demoVideoPlayLabel: "StreamKeeper 41초 데모 영상 재생",
    demoVideoWatchOnYoutube: "YouTube에서 보기",
    faqHeading: "자주 묻는 질문 (FAQ)",
    faqSubtitle: "무료 24시간 자동 라이브 녹화 서비스에 대해 자주 묻는 질문입니다.",
    faqs: [
      {
        q: "컴퓨터나 휴대폰을 꺼 두어도 24시간 자동 녹화가 되나요?",
        a: "네. 채널을 한 번만 등록해 두면 클라우드 서버가 24시간 방송 시작을 감지해 즉시 원본 화질로 자동 녹화합니다. 브라우저를 닫아도 끊김 없이 저장됩니다.",
      },
      {
        q: "신용카드 등록 없이 정말 100% 무료인가요?",
        a: "네. 유료 구독이나 결제 정보 없이 광고 기반으로 100% 무료 운영됩니다. 최대 2개 채널의 24시간 자동 녹화와 MP4 내보내기를 7일 단위로 무제한 무료 연장할 수 있습니다.",
      },
      {
        q: "녹화 화질과 다운로드 파일 형식은 무엇인가요?",
        a: "방송 원본 화질(최대 1080p60)을 무손실 리먹싱으로 보존합니다. 웹 브라우저에서 바로 재생하거나 모바일·PC·편집기에서 호환되는 표준 MP4로 다운로드할 수 있습니다.",
      },
      {
        q: "별도 프로그램이나 앱을 설치해야 하나요?",
        a: "아니요. 별도 설치나 서버 설정 없이 Windows, macOS, iOS, Android 웹 브라우저에서 바로 사용할 수 있습니다.",
      },
      {
        q: "내가 등록한 채널과 녹화 영상은 비공개로 보호되나요?",
        a: "네. 모든 채널 목록과 저장된 영상은 Google 로그인 계정별 비공개 워크스페이스에 안전하게 격리되며 다른 사용자에게 공개되지 않습니다.",
      },
      {
        q: "7일이 지난 뒤 무료 이용 기간을 어떻게 연장하나요?",
        a: "만료 3일 전부터(또는 만료 후 언제든) 로그인하여 '무료 연장(+7일)' 버튼을 누르면 즉시 7일이 갱신되고 일시 중지된 채널 녹화도 자동 재개됩니다.",
      },
    ],
  },
  {
    lang: "zh-CN",
    path: "/zh-cn",
    slug: "zh-cn",
    hreflang: "zh-Hans",
    ogLocale: "zh_CN",
    dir: "ltr",
    nativeName: "简体中文",
    title: "StreamKeeper — 免费24小时自动云端录播与1080p60 MP4下载",
    description:
      "云端24小时自动监控并录制 TikTok Live 原画质 1080p60 直播，无需安装软件或配置服务器，支持在线回放与免费一键导出 MP4 视频。",
    ogImageAlt: "StreamKeeper — 24小时云端自动直播录制与免费MP4导出",
    demoVideoHeading: "StreamKeeper 实机操作演示",
    demoVideoSubtitle:
      "41 秒快速预览：在发现页一键添加主播、1080p60 网页流畅回放以及免费一键导出 MP4。",
    demoVideoPlayLabel: "播放 StreamKeeper 41 秒产品演示视频",
    demoVideoWatchOnYoutube: "在 YouTube 观看",
    faqHeading: "常见问题 (FAQ)",
    faqSubtitle: "关于免费 24 小时云端自动录播与 MP4 导出的说明。",
    faqs: [
      {
        q: "关闭电脑或手机后，还能 24 小时自动录制直播吗？",
        a: "可以。只需将主播账号加入监控列表，云端会自动 24 小时检测开播状态并在开播瞬间按原画质开始录制，无需保持网页打开。",
      },
      {
        q: "真的完全免费、不需要绑定银行卡吗？",
        a: "是的。StreamKeeper 不设付费订阅，通过清爽广告维持 100% 免费运行。每个账号可免费监控 2 个频道并导出 MP4，到期前 3 天内随时可免费续期 7 天。",
      },
      {
        q: "支持什么录制画质和下载格式？",
        a: "直接保留直播间原始画质（最高 1080p60），支持网页端流畅播放以及一键无损封装为标准 MP4 文件下载。",
      },
      {
        q: "需要下载客户端或自己买服务器吗？",
        a: "不需要。全部检测、录制与存储均在云端完成，手机、平板和电脑浏览器打开即可使用。",
      },
      {
        q: "我添加的主播和录好的视频是私密的吗？",
        a: "是的。监控频道与录制文件完全隔离在您个人的 Google 登录空间内，不会对外公开或分享给他人。",
      },
      {
        q: "7 天免费有效期到期后怎么继续使用？",
        a: "在剩余最后 3 天内或到期后登录点击“免费续期（+7天）”，即可立刻刷新 7 天有效期，并自动恢复因到期暂停的频道录制。",
      },
    ],
  },
  {
    lang: "zh-TW",
    path: "/zh-tw",
    slug: "zh-tw",
    hreflang: "zh-Hant",
    ogLocale: "zh_TW",
    dir: "ltr",
    nativeName: "繁體中文",
    title: "StreamKeeper — 免費24小時自動雲端錄影與1080p60 MP4下載",
    description:
      "雲端24小時自動監控並錄製 TikTok Live 原畫質 1080p60 直播，免安裝軟體與免架設伺服器，支援線上回放及100%免費匯出 MP4 影片。",
    ogImageAlt: "StreamKeeper — 24小時雲端自動直播錄影與免費MP4匯出",
    demoVideoHeading: "StreamKeeper 實機操作示範",
    demoVideoSubtitle:
      "41 秒快速預覽：從探索頁一鍵追蹤創作者、1080p60 網頁順暢回放到免費一鍵下載 MP4。",
    demoVideoPlayLabel: "播放 StreamKeeper 41 秒產品示範影片",
    demoVideoWatchOnYoutube: "在 YouTube 觀看",
    faqHeading: "常見問題 (FAQ)",
    faqSubtitle: "關於免費 24 小時雲端自動錄影與 MP4 匯出的詳細說明。",
    faqs: [
      {
        q: "關掉電腦或手機後，還是會 24 小時自動錄影嗎？",
        a: "會的。只要將頻道加入追蹤名單，雲端就會 24 小時自動偵測開播狀態，並在主播開播當下立即以原畫質開始錄製，不需掛著瀏覽器。",
      },
      {
        q: "真的 100% 免費且不需要綁定信用卡嗎？",
        a: "是的。StreamKeeper 沒有任何付費方案，由清爽廣告支援完全免費運作。每個帳號可免費監控 2 個頻道並匯出 MP4，到期前 3 天內隨時免費續期 7 天。",
      },
      {
        q: "支援哪種錄影畫質與下載格式？",
        a: "保留直播原始最高畫質（最高 1080p60）並無損封裝，可直接在瀏覽器線上觀看，也能一鍵下載通用 MP4 檔案。",
      },
      {
        q: "需要安裝應用程式或自備伺服器嗎？",
        a: "完全不用。所有偵測與錄製皆在雲端執行，無論手機、平板或電腦瀏覽器都能直接使用。",
      },
      {
        q: "我的追蹤頻道與錄製影片會公開嗎？",
        a: "不會。所有頻道與存檔影片皆嚴格隔離在您的 Google 私人工作區內，絕不會公開或與其他用戶共享。",
      },
      {
        q: "7 天免費期限快到或過期了該怎麼續期？",
        a: "只要在最後 3 天內（或過期後隨時）登入點擊「免費續期（+7天）」，即可立即延續 7 天免費使用並自動恢復暫停的頻道。",
      },
    ],
  },
  {
    lang: "es",
    path: "/es",
    slug: "es",
    hreflang: "es",
    ogLocale: "es_ES",
    dir: "ltr",
    nativeName: "Español",
    title: "StreamKeeper — Grabador Automático de Directos 24/7 Gratis en MP4 1080p60",
    description:
      "Graba directos de TikTok Live automáticamente 24/7 en calidad original 1080p60 desde la nube. Mira online o descarga archivos MP4 100% gratis y sin instalar nada.",
    ogImageAlt: "StreamKeeper — Grabación automática de directos 24/7 y descarga MP4 gratis",
    demoVideoHeading: "Mira StreamKeeper en acción",
    demoVideoSubtitle:
      "Recorrido real de 41 segundos: añade un creador desde Descubrir, reproduce en 1080p60 y descarga MP4 en un clic.",
    demoVideoPlayLabel: "Reproducir video de demostración de StreamKeeper (41 segundos)",
    demoVideoWatchOnYoutube: "Ver en YouTube",
    faqHeading: "Preguntas Frecuentes",
    faqSubtitle: "Todo lo que necesitas saber sobre la grabación automática gratuita 24/7.",
    faqs: [
      {
        q: "¿StreamKeeper graba directos automáticamente 24/7 con mi PC apagado?",
        a: "Sí. Solo añade los canales a tu lista una vez. StreamKeeper supervisa en la nube las 24 horas y comienza a grabar en calidad original en cuanto el creador inicia directo.",
      },
      {
        q: "¿Es realmente 100% gratis sin tarjeta de crédito?",
        a: "Sí. No existen planes de pago ni suscripciones. El servicio se financia con anuncios limpios e incluye 2 canales 24/7 y exportación MP4 renovables gratis cada 7 días.",
      },
      {
        q: "¿En qué calidad se graban y descargan los videos?",
        a: "Se conserva la calidad original del directo hasta 1080p60 sin recodificar. Puedes reproducir online o descargar archivos MP4 listos para cualquier dispositivo o editor.",
      },
      {
        q: "¿Necesito instalar algún programa o configurar un servidor?",
        a: "No. Funciona 100% desde el navegador en móvil, tablet o PC sin descargar software ni contratar servidores.",
      },
      {
        q: "¿Mis canales y grabaciones guardadas son privadas?",
        a: "Sí. Cada cuenta de Google tiene un espacio privado aislado; tus canales y videos nunca se publican ni se comparten con terceros.",
      },
      {
        q: "¿Cómo renuevo mi acceso gratuito después de 7 días?",
        a: "Inicia sesión en los últimos 3 días (o después de expirar) y pulsa Renovar gratis (+7d). Tu acceso se extiende 7 días y tus canales pausados se reanudan solos.",
      },
    ],
  },
  {
    lang: "pt",
    path: "/pt",
    slug: "pt",
    hreflang: "pt",
    ogLocale: "pt_BR",
    dir: "ltr",
    nativeName: "Português",
    title: "StreamKeeper — Gravador Automático de Lives 24/7 Grátis em MP4 1080p60",
    description:
      "Monitore e grave lives do TikTok automaticamente 24/7 na nuvem em qualidade original 1080p60. Assista online ou baixe em MP4 100% grátis sem instalar nada.",
    ogImageAlt: "StreamKeeper — Gravação automática de lives 24/7 e download MP4 grátis",
    demoVideoHeading: "Veja o StreamKeeper em ação",
    demoVideoSubtitle:
      "Demonstração real de 41 segundos: adicione um criador em Descobrir, assista em 1080p60 e exporte MP4 em 1 clique.",
    demoVideoPlayLabel: "Reproduzir vídeo de demonstração do StreamKeeper (41 segundos)",
    demoVideoWatchOnYoutube: "Assistir no YouTube",
    faqHeading: "Perguntas Frequentes",
    faqSubtitle: "Saiba tudo sobre a gravação automática gratuita de lives na nuvem.",
    faqs: [
      {
        q: "O StreamKeeper grava lives 24/7 mesmo com meu celular ou PC desligado?",
        a: "Sim. Basta adicionar os canais uma vez. Nosso sistema na nuvem monitora 24 horas por dia e inicia a gravação em qualidade original assim que a live começa.",
      },
      {
        q: "É realmente 100% grátis sem precisar de cartão?",
        a: "Sim. Não há assinaturas pagas nem cobrança de cartão. O serviço é mantido por anúncios limpos com monitoramento de 2 canais e exportação MP4 renováveis grátis a cada 7 dias.",
      },
      {
        q: "Qual a qualidade e o formato de download das gravações?",
        a: "Capturamos na qualidade original da transmissão (até 1080p60) sem perda. Você pode assistir no navegador ou baixar arquivos MP4 compatíveis com qualquer aparelho.",
      },
      {
        q: "Preciso instalar algum aplicativo ou configurar servidor?",
        a: "Não. Tudo roda diretamente na nuvem pelo navegador em Windows, Mac, Android ou iOS.",
      },
      {
        q: "Meus canais monitorados e vídeos gravados são privados?",
        a: "Sim. Tudo fica isolado na sua conta Google privada e nunca é exibido publicamente para outros usuários.",
      },
      {
        q: "Como manter o acesso gratuito ativo após 7 dias?",
        a: "Nos últimos 3 dias (ou após expirar), entre na sua conta e clique em Renovar grátis (+7d) para ganhar mais 7 dias e retomar automaticamente os canais pausados.",
      },
    ],
  },
  {
    lang: "ru",
    path: "/ru",
    slug: "ru",
    hreflang: "ru",
    ogLocale: "ru_RU",
    dir: "ltr",
    nativeName: "Русский",
    title: "StreamKeeper — Бесплатная автозапись прямых эфиров 24/7 и скачивание MP4",
    description:
      "Автоматический мониторинг и запись эфиров TikTok Live 24/7 в облаке в оригинальном качестве 1080p60. Смотрите онлайн и скачивайте MP4 на 100% бесплатно.",
    ogImageAlt: "StreamKeeper — Автоматическая облачная запись стримов 24/7 и экспорт MP4",
    demoVideoHeading: "StreamKeeper в действии",
    demoVideoSubtitle:
      "41-секундный обзор: добавление канала через поиск, плавный просмотр в 1080p60 и экспорт MP4 в один клик.",
    demoVideoPlayLabel: "Воспроизвести 41-секундное демо-видео StreamKeeper",
    demoVideoWatchOnYoutube: "Смотреть на YouTube",
    faqHeading: "Частые вопросы (FAQ)",
    faqSubtitle: "Всё о бесплатной круглосуточной облачной записи прямых эфиров.",
    faqs: [
      {
        q: "Записывает ли StreamKeeper эфиры 24/7, если компьютер выключен?",
        a: "Да. Добавьте каналы один раз — облачный сервис круглосуточно отслеживает старт трансляций и мгновенно начинает запись в исходном качестве без участия вашего устройства.",
      },
      {
        q: "Сервис действительно на 100% бесплатный и без карты?",
        a: "Да. Платных подписок нет — сервис поддерживается ненавязчивой рекламой. Каждый аккаунт получает 2 канала и экспорт MP4 с бесплатным продлением на 7 дней.",
      },
      {
        q: "В каком качестве и формате сохраняются записи?",
        a: "Трансляции сохраняются в оригинальном качестве до 1080p60 без перекодирования. Видео можно смотреть прямо в браузере или скачать в стандартном формате MP4.",
      },
      {
        q: "Нужно ли устанавливать программы или арендовать сервер?",
        a: "Нет. Вся работа идёт в облаке через обычный браузер на компьютере, смартфоне или планшете.",
      },
      {
        q: "Приватны ли мои каналы и сохранённые записи?",
        a: "Да. Список каналов и архив записей доступны только в вашем личном аккаунте Google и никогда не публикуются в открытом доступе.",
      },
      {
        q: "Как продлить бесплатный доступ через 7 дней?",
        a: "В последние 3 дня перед окончанием (или после паузы) нажмите «Продлить бесплатно (+7 дн.)» — доступ обновится ещё на 7 дней, а приостановленные каналы автоматически возобновят запись.",
      },
    ],
  },
  {
    lang: "tr",
    path: "/tr",
    slug: "tr",
    hreflang: "tr",
    ogLocale: "tr_TR",
    dir: "ltr",
    nativeName: "Türkçe",
    title: "StreamKeeper — Ücretsiz 7/24 Otomatik Canlı Yayın Kaydedici ve MP4 İndirme",
    description:
      "TikTok Live yayınlarını bulutta 7/24 orijinal 1080p60 kalitede otomatik kaydedin. Program kurmadan tarayıcıda izleyin ve %100 ücretsiz MP4 indirin.",
    ogImageAlt: "StreamKeeper — 7/24 Otomatik Canlı Yayın Arşivleme ve Ücretsiz MP4 İndirme",
    demoVideoHeading: "StreamKeeper'ı canlı izleyin",
    demoVideoSubtitle:
      "41 saniyelik gerçek demo: Keşfet'ten yayıncı ekleme, 1080p60 tarayıcı oynatma ve tek tıkla MP4 indirme.",
    demoVideoPlayLabel: "StreamKeeper 41 saniyelik ürün demo videosunu oynat",
    demoVideoWatchOnYoutube: "YouTube'da izle",
    faqHeading: "Sıkça Sorulan Sorular",
    faqSubtitle: "Ücretsiz 7/24 otomatik bulut canlı yayın kaydı hakkında merak edilenler.",
    faqs: [
      {
        q: "Bilgisayarım veya telefonum kapalıyken 7/24 otomatik kayıt yapılır mı?",
        a: "Evet. Kanalları bir kez eklemeniz yeterli; bulut sistemimiz 7/24 yayın durumunu kontrol eder ve yayıncı canlıya geçtiği anda orijinal kalitede kaydı başlatır.",
      },
      {
        q: "Kredi kartı olmadan gerçekten %100 ücretsiz mi?",
        a: "Evet. Ücretli abonelik yoktur; servis temiz reklamlarla %100 ücretsiz çalışır. Her hesap 2 kanal ve MP4 indirme hakkını 7 günde bir ücretsiz yenileyebilir.",
      },
      {
        q: "Hangi video kalitesi ve indirme formatı destekleniyor?",
        a: "Yayınlar kayıpsız olarak orijinal kalitede (1080p60'a kadar) kaydedilir. Tarayıcıda izleyebilir veya tüm cihazlarla uyumlu standart MP4 olarak indirebilirsiniz.",
      },
      {
        q: "Herhangi bir yazılım veya uygulama kurmam gerekir mi?",
        a: "Hayır. Kurulum veya sunucu ayarı gerekmeden mobil ve masaüstü tarayıcınızdan doğrudan kullanabilirsiniz.",
      },
      {
        q: "Takip ettiğim kanallar ve kayıtlar gizli mi kalır?",
        a: "Evet. İzleme listeniz ve arşivlenen videolarınız yalnızca Google hesabınıza özel çalışma alanında saklanır ve başkalarıyla paylaşılmaz.",
      },
      {
        q: "7 gün dolunca ücretsiz erişimimi nasıl uzatırım?",
        a: "Son 3 gün içinde (veya süre dolduktan sonra) giriş yapıp Ücretsiz Yenile (+7g) düğmesine tıklayın; erişiminiz 7 gün daha uzar ve duraklatılan kanallar otomatik devam eder.",
      },
    ],
  },
  {
    lang: "ar",
    path: "/ar",
    slug: "ar",
    hreflang: "ar",
    ogLocale: "ar_AR",
    dir: "rtl",
    nativeName: "العربية",
    title: "StreamKeeper — تسجيل البث المباشر تلقائياً 24/7 مجاناً وتنزيل MP4 بجودة 1080p60",
    description:
      "راقب وسجّل بثوث تيك توك المباشرة تلقائياً 24/7 في السحابة بالجودة الأصلية 1080p60. شاهد عبر المتصفح وحمّل ملفات MP4 مجاناً 100% دون تثبيت أي برامج.",
    ogImageAlt: "StreamKeeper — تسجيل البث المباشر السحابي التلقائي 24/7 وتنزيل MP4 مجاناً",
    demoVideoHeading: "شاهد StreamKeeper أثناء العمل",
    demoVideoSubtitle:
      "جولة سريعة مدتها 41 ثانية: إضافة قناة من الاستكشاف، التشغيل بجودة 1080p60، وتنزيل ملف MP4 بنقرة واحدة.",
    demoVideoPlayLabel: "تشغيل فيديو العرض التوضيحي لـ StreamKeeper (41 ثانية)",
    demoVideoWatchOnYoutube: "المشاهدة على YouTube",
    faqHeading: "الأسئلة الشائعة",
    faqSubtitle: "كل ما تحتاج معرفته حول التسجيل السحابي التلقائي المجاني على مدار الساعة.",
    faqs: [
      {
        q: "هل يسجّل StreamKeeper البث المباشر تلقائياً حتى عند إغلاق هاتفي أو حاسوبي؟",
        a: "نعم. أضف القنوات مرة واحدة فقط، وسيقوم النظام السحابي بمراقبة البث 24/7 وبدء التسجيل بالجودة الأصلية فور انطلاق البث المباشر دون إبقاء المتصفح مفتوحاً.",
      },
      {
        q: "هل الخدمة مجانية فعلاً 100% بدون بطاقة ائتمان؟",
        a: "نعم. لا توجد أي اشتراكات مدفوعة؛ تعمل المنصة مجاناً بالكامل بدعم الإعلانات النظيفة وتشمل قناتين وتصدير MP4 مع تجديد مجاني كل 7 أيام.",
      },
      {
        q: "ما جودة التسجيل وصيغة التحميل المتاحة؟",
        a: "يُحفظ البث بالجودة الأصلية حتى 1080p60 دون فقدان جودة، مع إمكانية المشاهدة الفورية في المتصفح أو تنزيل ملف MP4 قياسي متوافق مع جميع الأجهزة.",
      },
      {
        q: "هل أحتاج إلى تثبيت تطبيق أو إعداد خادم خاص؟",
        a: "لا. كل شيء يعمل مباشرة من المتصفح في السحابة على الهواتف والأجهزة اللوحية والحواسيب دون أي إعدادات تقنية.",
      },
      {
        q: "هل قنواتي وتسجيلاتي المحفوظة خاصة؟",
        a: "نعم. جميع القنوات والفيديوهات المسجلة معزولة تماماً داخل حساب Google الخاص بك ولا يتم نشرها أو مشاركتها مع أي مستخدم آخر.",
      },
      {
        q: "كيف أجدّد الوصول المجاني بعد انتهاء 7 أيام؟",
        a: "سجّل الدخول خلال آخر 3 أيام (أو بعد الانتهاء) واضغط على تجديد مجاني (+7 أيام) لتمديد الخدمة فوراً واستئناف القنوات المتوقفة تلقائياً.",
      },
    ],
  },
  {
    lang: "ms",
    path: "/ms",
    slug: "ms",
    hreflang: "ms",
    ogLocale: "ms_MY",
    dir: "ltr",
    nativeName: "Bahasa Melayu",
    title: "StreamKeeper — Perakam Siaran Langsung Automatik 24/7 Percuma & Muat Turun MP4",
    description:
      "Pantau dan rakam TikTok Live secara automatik 24/7 di awan dalam kualiti asal 1080p60. Tonton dalam pelayar atau muat turun MP4 100% percuma tanpa pemasangan.",
    ogImageAlt: "StreamKeeper — Rakaman Siaran Langsung Automatik 24/7 & Eksport MP4 Percuma",
    demoVideoHeading: "Lihat StreamKeeper beraksi",
    demoVideoSubtitle:
      "Demo 41 saat sebenar: tambah pencipta dari Teroka, tonton terus dalam 1080p60 dan muat turun MP4 dengan 1 klik.",
    demoVideoPlayLabel: "Mainkan video demo produk StreamKeeper (41 saat)",
    demoVideoWatchOnYoutube: "Tonton di YouTube",
    faqHeading: "Soalan Lazim (FAQ)",
    faqSubtitle: "Semua yang anda perlu tahu tentang rakaman langsung awan automatik 24/7 percuma.",
    faqs: [
      {
        q: "Adakah StreamKeeper merakam secara automatik 24/7 walaupun telefon atau PC dimatikan?",
        a: "Ya. Tambah saluran sekali sahaja dan sistem awan kami memantau 24/7 serta memulakan rakaman berkualiti asal sebaik sahaja pencipta mula bersiaran langsung.",
      },
      {
        q: "Adakah ia benar-benar 100% percuma tanpa kad kredit?",
        a: "Ya. Tiada pelan berbayar atau kad diperlukan. Platform ini 100% percuma disokong iklan bersih dengan 2 saluran aktif dan eksport MP4 yang boleh diperbaharui percuma setiap 7 hari.",
      },
      {
        q: "Apakah kualiti video dan format muat turun yang disokong?",
        a: "Siaran dirakam dalam kualiti sumber asal sehingga 1080p60 tanpa kehilangan kualiti. Anda boleh menonton terus dalam pelayar atau memuat turun fail MP4 standard.",
      },
      {
        q: "Perlukah saya memasang perisian atau menyediakan pelayan?",
        a: "Tidak perlu. Semuanya berjalan di awan terus melalui pelayar mudah alih atau desktop tanpa sebarang tetapan teknikal.",
      },
      {
        q: "Adakah saluran dan rakaman simpanan saya bersifat peribadi?",
        a: "Ya. Semua saluran dan rakaman disimpan secara terasing dalam ruang kerja akaun Google peribadi anda dan tidak pernah dikongsi secara awam.",
      },
      {
        q: "Bagaimanakah cara menyambung akses percuma selepas 7 hari?",
        a: "Log masuk dalam 3 hari terakhir (atau selepas tamat tempoh) dan klik Perbaharui Percuma (+7h) untuk menyambung 7 hari baharu serta menyambung semula saluran secara automatik.",
      },
    ],
  },
] as const;

const BY_LANG = new Map<Lang, SeoLocaleEntry>(SEO_LOCALE_ENTRIES.map((e) => [e.lang, e]));
const BY_SLUG = new Map<string, SeoLocaleEntry>(
  SEO_LOCALE_ENTRIES.filter((e) => e.slug.length > 0).map((e) => [e.slug, e]),
);

export function getSeoLocaleByLang(lang: Lang): SeoLocaleEntry {
  return BY_LANG.get(lang) ?? SEO_LOCALE_ENTRIES[0]!;
}

/**
 * Resolve a non-English localized landing slug (e.g. `"ja"`, `"zh-cn"`).
 * Returns `null` for unknown paths so callers can emit real 404s (zero Soft 404s).
 */
export function resolveSeoLocaleSlug(rawSlug: string | null | undefined): SeoLocaleEntry | null {
  if (!rawSlug) return null;
  return BY_SLUG.get(rawSlug.trim().toLowerCase()) ?? null;
}

/**
 * Resolve a clean localized landing pathname (`"/"`, `"/ja"`, `"/zh-cn"`, etc.).
 * Returns `null` for non-landing paths.
 */
export function resolveSeoLandingPath(pathname: string): SeoLocaleEntry | null {
  const clean = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (clean === "/") return SEO_LOCALE_ENTRIES[0]!;
  if (!clean.startsWith("/")) return null;
  const seg = clean.slice(1);
  if (seg.includes("/")) return null;
  return BY_SLUG.get(seg.toLowerCase()) ?? null;
}

export function getLocalizedLandingPath(lang: Lang): string {
  return getSeoLocaleByLang(lang).path;
}
