import type { TermsLegalCopy } from "../types";

const trTerms: TermsLegalCopy = {
  title: "Hizmet Şartları",
  leadBilling:
    "StreamKeeper üzerindeki hizmet kapsamını, telif hakkı sorumluluğunu ve plan haklarını düzenleyen açık şartlar.",
  leadNoBilling:
    "StreamKeeper üzerindeki hizmet kapsamını, telif hakkı sorumluluğunu ve adil kullanım sınırlarını düzenleyen açık şartlar.",
  highlights: {
    personal: {
      title: "Kişisel ve içerik üreticisi yedeklemeleri",
      desc: "Kişisel kullanım ve içerik üreticisi iş akışları için herkese açık yayınların otomatik arşivlenmesi.",
    },
    limitsBilling: {
      title: "Net plan sınırları",
      desc: "Kanal kotaları, 7 günlük ücretsiz deneme süresi ve MP4 dışa aktarma erişimi her plan kademesine göre açıkça belirlenir.",
    },
    limitsNoBilling: {
      title: "Net kullanım sınırları",
      desc: "2 kanallık kota ve 7 günlük ücretsiz deneme süresi, otomatik kaydın tüm kullanıcılar için güvenilir kalmasını sağlar.",
    },
    copyright: {
      title: "Telif hakkına saygı",
      desc: "Arşivlenen yayınlar üzerindeki yasal hakların sorumluluğu kullanıcılara aittir.",
    },
  },
  sections: {
    scope: {
      shortTitle: "Kapsam ve Kabul",
      title: "Şartların Kabulü ve Hizmet Kapsamı",
      paragraphs: [
        "StreamKeeper üzerinde bir hesap oluşturarak, oturum açarak veya herhangi bir özelliği kullanarak bu Hizmet Şartları ile bağlı olmayı kabul etmiş olursunuz.",
        "StreamKeeper; kişisel yedeklemeleri ve içerik üreticisi arşivleme iş akışlarını desteklemek amacıyla, herkese açık canlı yayınlar için otomatik yayın izleme, kayıt, çevrim içi akış oynatma ve MP4 indirme araçları sunar.",
        "Bölgesel erişilebilirlik: StreamKeeper, yalnızca Vietnam dışındaki uluslararası kullanıcılar için Fransa'daki (Avrupa Birliği) altyapı üzerinden işletilmektedir. Hizmet, Vietnam'da bulunan kullanıcılara sunulmaz, bu kullanıcılara yönelik değildir ve kullanımlarına açık değildir; Vietnam'dan erişim teknik olarak kısıtlanmıştır ve coğrafi kısıtlamaları aşmak için VPN, proxy veya başka yöntemlerin kullanılması bu Şartların ihlalidir.",
      ],
    },
    accountSecurity: {
      shortTitle: "Hesap Güvenliği",
      title: "Hesap ve Güvenlik Sorumlulukları",
      intro: "Hesabınız üzerinden gerçekleştirilen tüm işlemlerden siz sorumlusunuz:",
      bullets: [
        "Özel video oynatma bağlantılarını veya aktif oturumları yetkisiz üçüncü taraflarla paylaşmayın.",
        "7 günlük ücretsiz deneme sınırlarını aşmak veya paylaşımlı kayıt kapasitesini kötüye kullanmak amacıyla otomatik toplu hesap oluşturmayın.",
        "Hesabınıza yetkisiz erişim sağlandığından şüpheleniyorsanız derhâl bir yöneticiyi bilgilendirin.",
      ],
    },
    userResponsibility: {
      shortTitle: "Telif Hakkı ve DMCA",
      title: "İçerik Sorumluluğu ve Telif Hakkı (DMCA)",
      paragraphs: [
        "Takip ettiğiniz kanallardan ve arşivlenen kayıtların nasıl kullanıldığından yalnızca siz sorumlusunuz. StreamKeeper yalnızca kullanıcının seçimi doğrultusunda çalışan otomatik bir arşivleme aracı olarak görev yapar.",
        "Hizmeti; telif hakkı yasalarını, platform kurallarını veya yürürlükteki mevzuatı ihlal edecek şekilde içerik kopyalamak, yeniden dağıtmak ya da ticarileştirmek için kullanamazsınız.",
        "Geçerli bir DMCA kaldırma bildirimi alındığında, yöneticiler önceden bildirimde bulunmaksızın ilgili kanal izlemesini devre dışı bırakabilir ve etkilenen kayıtları kaldırabilir.",
      ],
    },
    plansBilling: {
      shortTitleBilling: "Planlar ve Faturalandırma",
      shortTitleNoBilling: "Kotalar ve Erişim",
      titleBilling: "Planlar, Kotalar ve Faturalandırma",
      titleNoBilling: "Kullanım Kotaları ve Deneme Süresi",
      introBilling:
        "Abonelik sınırları ve fiyatlandırma, Fiyatlandırma sayfamızda şeffaf biçimde yayımlanır:",
      introNoBilling:
        "Paylaşımlı altyapı üzerinde otomatik canlı yayın kaydının kararlı kalması için her hesap açık kullanım sınırlarına tabidir:",
      bulletsBilling: [
        "7 Günlük Ücretsiz Deneme ($0 / 7 gün): ilk 7 gün boyunca tarayıcıda çevrim içi oynatma ile en fazla 2 izlenen kanal; MP4 indirme dahil değildir.",
        "Pro ($5.99/ay): en fazla 10 izlenen kanal, sınırsız MP4 indirme ve öncelikli 1080p60 orijinal kalite kayıt.",
        "Studio ($14.99/ay): en fazla 35 izlenen kanal (kararlılık sınırı), tüm Pro özellikleri, öncelikli dışa aktarma kuyruğu ve öncelikli destek.",
        "Küresel ödeme: USD ödemeleri ve vergi faturaları Polar.sh (Merchant of Record) tarafından güvenli şekilde işlenir. Plan hakları, doğrulanan ödeme onayının ardından otomatik olarak etkinleştirilir.",
        "Süre sonu ve yenileme: 7 günlük deneme veya ücretli bir planın süresi dolduğunda ya da iptal edildiğinde otomatik kanal kaydı otomatik olarak duraklatılır; mevcut kayıtlar ise saklama süresi boyunca çevrim içi izlenebilir durumda kalır. Devam etmek için istediğiniz zaman yenileyebilir veya yükseltebilirsiniz.",
      ],
      bulletsNoBilling: [
        "7 Günlük Ücretsiz Erişim: yeni hesaplar ilk 7 günlük süre içinde en fazla 2 kanalı otomatik olarak izleyebilir, kayıtları tarayıcıda çevrim içi izleyebilir ve MP4 dosyalarını dışa aktarabilir.",
        "7 günün ardından: sunucu kapasitesini korumak için otomatik kanal izleme ve yeni MP4 dışa aktarma işlemleri otomatik olarak duraklatılır; mevcut kayıtlar ise saklama süresi boyunca çevrim içi izlenebilir durumda kalır.",
        "Gelecek güncellemeler: ileride sunulabilecek ek kademeler veya genişletilmiş kotalar yürürlüğe girmeden önce açıkça duyurulacaktır.",
      ],
    },
    fairUse: {
      shortTitle: "Adil Kullanım ve Sınırlar",
      title: "Adil Kullanım ve Hizmet Koruması",
      intro:
        "Kaydın tüm kullanıcılar için güvenilir kalması amacıyla StreamKeeper adil kullanım önlemleri uygular:",
      bullets: [
        "Makul istek sınırları ve kullanıcı başına en fazla 5 adet eşzamanlı süresi dolmamış bekleyen sipariş limiti.",
        "Hizmet reddi (DoS) saldırılarının, güvenlik açığı taramalarının, dışa aktarma istismarının veya sahte ödeme onaylarının yasaklanması.",
        "Yoğun yük dönemlerinde MP4 dışa aktarma görevleri adil bir kuyruk sırasına alınabilir.",
      ],
      bulletsNoBilling: [
        "Otomatik kaydın herkes için güvenilir kalmasını sağlamak amacıyla makul istek hızı sınırları.",
        "Hizmet reddi (DoS) saldırılarının, güvenlik açığı taramalarının veya otomatik dışa aktarma istismarının yasaklanması.",
        "Yoğun yük dönemlerinde MP4 dışa aktarma görevleri adil bir kuyruk sırasına alınabilir.",
      ],
    },
    availability: {
      shortTitle: "Erişilebilirlik ve Feragat",
      title: "Hizmet Erişilebilirliği ve Sorumluluk Reddi",
      paragraphs: [
        'Hizmet "olduğu gibi" ("as-is") esasıyla sunulur. Güvenilirliği en üst düzeye çıkarmak için yedekli kayıt sunucuları ve otomatik yeniden deneme mekanizmaları işletsek de kaynak yayın platformlarının protokol değiştirmesi veya kesinti yaşaması hâlinde kesintisiz kayıt garanti edilemez.',
        "Yasaların izin verdiği azami ölçüde, StreamKeeper kaçırılan yayın bölümlerinden veya planlı saklama süresi temizliklerinden kaynaklanan dolaylı zararlardan sorumlu değildir.",
      ],
    },
    enforcement: {
      shortTitle: "Uygulama ve Güncellemeler",
      title: "Uygulama ve Bu Şartlardaki Güncellemeler",
      paragraphs: [
        "Yöneticiler; bu şartları esaslı biçimde ihlal eden, ödeme işlemlerinde sahtecilik yapan veya platform kararlılığını tehdit eden hesapları askıya alma, kısıtlama ya da sonlandırma hakkını saklı tutar.",
        "Bu Hizmet Şartları, yeni özellikleri veya operasyonel kuralları yansıtmak üzere dönemsel olarak güncellenebilir. StreamKeeper kullanımına devam etmeniz, yayımlanan en güncel sürümü kabul ettiğiniz anlamına gelir.",
      ],
      paragraphsNoBilling: [
        "Yöneticiler; bu şartları esaslı biçimde ihlal eden, paylaşımlı kayıt kapasitesini kötüye kullanan veya platform kararlılığını tehdit eden hesapları askıya alma, kısıtlama ya da sonlandırma hakkını saklı tutar.",
        "Bu Hizmet Şartları, yeni özellikleri veya operasyonel kuralları yansıtmak üzere dönemsel olarak güncellenebilir. Önemli veri işleme değişiklikleri meydana geldiğinde güncel açık onayınızı talep ederiz.",
      ],
    },
  },
  relatedTitleBilling: "Gizlilik ve planlar",
  relatedTitleNoBilling: "Gizliliğiniz hakkında bilgi edinin",
  relatedDescBilling:
    "StreamKeeper'ın oturumunuzu nasıl koruduğunu öğrenin ve 7 Günlük Ücretsiz Deneme, Pro ile Studio planlarımızı karşılaştırın.",
  relatedDescNoBilling:
    "StreamKeeper'ın oturum açma bilgilerinizi nasıl koruduğunu ve her hesabın verilerini nasıl izole tuttuğunu öğrenin.",
};

export default trTerms;
