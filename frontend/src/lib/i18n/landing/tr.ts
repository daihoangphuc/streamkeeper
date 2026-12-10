import type { LandingCopy } from "./types";

const trLanding: LandingCopy = {
  workspaceAdmin: "Yönetim panelini aç",
  workspaceUser: "Kanalları yönet",
  heroEyebrow: "Otomatik yayın arşivleme",
  heroTitle: "Her canlı yayını otomatik kaydedin, tek bir kareyi bile kaçırmayın.",
  heroDescription:
    "TikTok Live kanallarını 24/7 izleyin, yayıncılar canlı yayına geçer geçmez orijinal kalitede otomatik kaydedin, tarayıcınızdan izleyin ve dilediğinizde MP4 olarak indirin — sunucu kurulumu gerekmez.",
  ctaStartTrial: "7 günlük ücretsiz denemeyi başlat",
  ctaViewPricing: "Fiyatlandırmayı gör",
  ctaSignIn: "Giriş yap",
  stat1Desc: "Net orijinal kalite",
  stat2Title: "İzle & MP4",
  stat2Desc: "Çevrimiçi izleyin veya indirin",
  stat3Desc: "Kesintisiz canlı yayın algılama",
  flowAria: "Otomatik kayıt iş akışı",
  flowTitle: "Otomatik Kayıt Akışı",
  flowStatus: "24/7 kesintisiz aktif",
  flowMetricFreeTrial: "7 gün ücretsiz",
  pipelineStages: [
    {
      title: "Canlı Yayın Algılama",
      subtitle: "Otomatik yayın durumu kontrolü",
      badge: "Otomatik",
      metric: "24/7",
    },
    {
      title: "Otomatik Kayıt",
      subtitle: "Yayın başladığı anda kayda geçer",
      badge: "Kayıt",
      metric: "1080p60",
    },
    {
      title: "Çevrimiçi Oynatma",
      subtitle: "Mobil ve masaüstünde akıcı izleme",
      badge: "İzle",
      metric: "Her cihaz",
    },
    {
      title: "MP4 İndirme",
      subtitle: "Orijinal kalitede net video dışa aktarımı",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "Nasıl çalışır",
  howSubtitle: "Bir kez kurun; otomatik izleme ve arşivleme her yayını sizin yerinize halletsin.",
  steps: [
    {
      title: "İzlenecek kanalları ekleyin",
      desc: "Otomatik izlemeyi başlatmak için kullanıcı adını girin veya Keşfet'ten yayıncı seçin.",
    },
    {
      title: "Otomatik algılayın ve kaydedin",
      desc: "StreamKeeper yayın durumunu 24/7 takip eder ve yayıncı canlıya geçtiği anda orijinal kalitede kaydı başlatır.",
    },
    {
      title: "Çevrimiçi izleyin veya MP4 indirin",
      desc: "Masaüstü veya mobilde tarayıcınızdan akıcı biçimde izleyin, Pro ile tek tıkla MP4 dosyalarını indirin.",
    },
  ],
  step3DescNoBilling:
    "Masaüstü veya mobilde tarayıcınızdan akıcı biçimde izleyin ve tek tıkla MP4 dosyalarını indirin.",
  capabilitiesTitle: "Güvenilir canlı yayın arşivleme için tasarlandı",
  capabilitiesSubtitle:
    "Yayın algılamadan akıcı tarayıcı oynatımına ve MP4 indirmeye kadar her adım otomatik çalışır.",
  capabilities: [
    {
      title: "Orijinal 1080p60 kayıt kalitesi",
      desc: "Doğrudan yayından elde edilen en yüksek görüntü çözünürlüğünü ve ses netliğini korur.",
    },
    {
      title: "Otomatik bulut depolama",
      desc: "Kayıtlar kanala göre otomatik olarak saklanır ve düzenlenir — sunucu veya teknik kurulum gerekmez.",
    },
    {
      title: "Hesaba özel gizli çalışma alanı",
      desc: "Kanallarınız ve kayıtlı videolarınız hızlı ve güvenli Google girişi ile yalnızca hesabınıza özel kalır.",
    },
    {
      title: "Masaüstü ve mobil uyumlu",
      desc: "Her ekran ve video oynatıcı; açık veya koyu temada telefon, tablet ve masaüstüne kusursuz uyum sağlar.",
    },
  ],
  pricingTitle: "Hacminize uygun planı seçin",
  pricingSubtitle:
    "2 izlenen kanalla 7 gün ücretsiz deneyin; kesintisiz kayıt ve MP4 indirme için dilediğiniz zaman Pro veya Studio'ya geçin.",
  pricingCompare: "Tüm özellikleri karşılaştır",
  choosePlan: "{plan} planını seç",
  planPreviews: [
    {
      id: "free",
      name: "Ücretsiz Deneme",
      period: "/ 7 gün",
      summary: "7 günlük deneme · 2 kanal",
      bullets: [
        "7 gün boyunca 24/7 orijinal kalitede kayıt",
        "Kart gerekmeden her cihazda akıcı çevrimiçi izleme",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ ay",
      summary: "10 kanal + Sınırsız MP4 dışa aktarma",
      bullets: ["Sınırsız MP4 indirme", "Öncelikli 1080p60 kayıt kalitesi"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ ay",
      summary: "35 kanal + Öncelikli MP4 kuyruğu",
      bullets: ["Ajanslar ve editörler için tasarlandı", "Tüm Pro özellikleri ve öncelikli destek"],
    },
  ],
  freeCtaEyebrow: "7 günlük ücretsiz erişim · Kart gerekmez",
  freeCtaTitle: "Otomatik canlı yayın kaydına bugün başlayın",
  freeCtaDesc:
    "7 gün boyunca 2 kanalı 24/7 otomatik izlemek, tarayıcınızda akıcı biçimde seyretmek ve orijinal kalitede MP4 videolar indirmek için Google ile giriş yapın.",
};

export default trLanding;
