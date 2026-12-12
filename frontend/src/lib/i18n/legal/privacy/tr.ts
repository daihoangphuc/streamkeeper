import type { PrivacyLegalCopy } from "../types";

const trPrivacy: PrivacyLegalCopy = {
  title: "Gizlilik Politikası",
  lead: "StreamKeeper yalnızca temel hesap bilgilerini toplar, oturumlarınızı güvenle korur ve her kullanıcının verilerini gizli tutar.",
  highlights: [
    {
      title: "Güvenli oturumlar",
      desc: "Google oturumları, tarayıcınızda parola veya hassas belirteç saklanmadan güvenli biçimde şifrelenir.",
    },
    {
      title: "Hesaba özel gizli veriler",
      desc: "İzlenen kanallar ve kayıtlar her hesap için kesin olarak birbirinden ayrılır.",
    },
    {
      title: "Veri satışı yapılmaz",
      desc: "Hesabınızı çalıştırmak için yalnızca temel kimlik bilgileri (e-posta, ad, profil fotoğrafı) kullanılır.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Kapsam ve Toplanan Veriler",
      title: "Kapsam ve Topladığımız Bilgiler",
      intro:
        "Bu Gizlilik Politikası, Vietnam dışından StreamKeeper platformuna erişen uygun uluslararası ziyaretçiler ve kullanıcılar için geçerlidir. Hizmet Vietnam'da sunulmamaktadır ve Vietnam'da bulunan kullanıcılardan bilerek kişisel veri toplamaz. Platformu güvenli biçimde işletmek için yalnızca kesinlikle gerekli olan temel kişisel verileri toplarız (hiçbir zaman özel nitelikli kişisel veri veya davranışsal reklam profili toplamayız):",
      bulletGoogle:
        "Google hesap profili: Hesabınızı oluşturmak ve tanımlamak için kullanılan e-posta adresi, görünen ad ve profil fotoğrafı.",
      bulletActivity:
        "Çalışma alanı etkinlikleri: Hesabınıza bağlı izlenen canlı yayın kanalları, kayıt tercihleri, yakalama geçmişi ve kayıtlar.",
      bulletBilling:
        "Fatura sipariş kayıtları: Bir plan yükseltmesi başlattığınızda ödeme sipariş kodu, seçilen plan seviyesi, faturalandırma dönemi ve işlem referansı. StreamKeeper hiçbir zaman kredi kartı numaralarını, CVV kodlarını veya bankacılık parolalarını toplamaz ya da saklamaz.",
      bulletTech:
        "Temel teknik günlükler: Kötüye kullanımı önleme ve sorun giderme amacıyla IP adresi, tarayıcı türü ve erişim tanılama kayıtları.",
    },
    dataUsage: {
      shortTitle: "Veri Kullanımı",
      title: "Toplanan Bilgileri Nasıl Kullanıyoruz?",
      intro: "Toplanan bilgiler yalnızca hizmeti sunmak ve korumak amacıyla kullanılır:",
      bulletAuthBilling:
        "Oturumları güvenli biçimde doğrulamak ve abonelik limitlerinizi uygulamak (Ücretsiz Deneme, Pro, Studio).",
      bulletAuthNoBilling:
        "Oturumları güvenli biçimde doğrulamak ve hesap kullanım kotalarınızı uygulamak.",
      bulletCore:
        "Yapılandırdığınız kanallar için yayın durumunu izlemek, canlı yayınları kaydetmek, çevrimiçi oynatma sunmak ve MP4 indirmeleri oluşturmak.",
      bulletBillingVerify:
        "Geçerli plan yükseltmelerini doğru şekilde doğrulayıp etkinleştirmek ve mükerrer işlemleri önlemek.",
      bulletProtect:
        "Sistem altyapısını otomatik spam girişimlerine ve yetkisiz erişime karşı korumak.",
    },
    sessionIsolation: {
      shortTitle: "Oturumlar ve İzolasyon",
      title: "Oturum Güvenliği ve Hesap Gizliliği",
      paragraphs: [
        "Google ile oturum açtığınızda, oturumunuz sunucu tarafından yönetilen şifreli güvenli çerezlerle korunur.",
        "Tarayıcı yerel depolama alanında hiçbir parola veya hassas kimlik bilgisi saklanmaz; böylece hesap güvenliği riski en aza indirilir.",
        "İzlenen kanallar ve kaydedilen içerikler kesin olarak sizin hesabınızla sınırlandırılır ve video oynatma bağlantıları yetkisiz paylaşımı önlemek için otomatik olarak sona erer.",
        "Platform yöneticileri yalnızca teknik destek sağlarken veya geçerli DMCA/uyumluluk taleplerini yerine getirirken çalışma alanı kanallarını ya da kayıtları salt okunur modda inceler; her erişim denetim hesap verebilirliği için günlüğe kaydedilir.",
      ],
    },
    thirdParties: {
      shortTitle: "Üçüncü Taraf Sağlayıcılar",
      title: "Temel Altyapı Sağlayıcıları",
      intro:
        "StreamKeeper kişisel bilgilerinizi reklam amacıyla hiçbir zaman satmaz, kiralamaz veya takas etmez. Veriler yalnızca hizmetin çalışması için zorunlu olan temel altyapı üzerinden aktarılır:",
      bulletGoogle:
        "Google Identity Services: Oturum açmayı seçtiğinizde Google hesabınızı doğrular.",
      bulletNetwork:
        "AB ve küresel bulut güvenliği altyapısı: Birincil hesap ve uygulama sunucuları Fransa'da (Avrupa Birliği) barındırılır; TLS ve AES-256-GCM şifrelemesiyle Cloudflare'in küresel uç ağı üzerinden korunur ve iletilir.",
      bulletAds:
        "Korumalı alanlı reklam ve sponsor iş ortakları: StreamKeeper'ı ücretli abonelik olmadan ücretsiz tutmak için seçili çalışma alanı sayfalarında izole edilmiş banner reklamlar gösterilebilir. Reklamlar varsayılan olarak hesap oturumunuza erişmeden çerezsiz bağlamsal olarak sunulur ve reklam çerezi tercihlerinizi Hesap → Gizlilik ve Verilerim bölümünden istediğiniz zaman değiştirebilirsiniz.",
      bulletPayment:
        "Ödeme doğrulama iş ortakları (yükseltme sırasında): Yalnızca yükseltmeyi onaylamak için gereken sipariş kodunu ve tutarı alır.",
    },
    retention: {
      shortTitle: "Saklama ve Temizlik",
      title: "Kayıt Saklama ve Otomatik Temizleme",
      paragraphs: [
        "Arşivlenen kayıtlar, geçerli platform saklama politikalarına göre (varsayılan 7 gün) yönetilen bulut depolama alanında saklanır. Süresi dolan geçici MP4 dışa aktarımları, saklama süresini aşan kayıtlar ve süresi dolmuş etkin olmayan ücretsiz deneme hesapları (süre dolumundan 30 gün sonra) otomatik olarak temizlenir.",
        "Bir kaydı sildiğinizde, bir kanalı kaldırdığınızda veya Hesap → Gizlilik ve Verilerim üzerinden hesabınızı sildiğinizde kişisel verileriniz ve sahiplik bağlantılarınız derhal kaldırılır; ilgili dosyaya başka hiçbir hesap referans vermediğinde temel depolama dosyaları kalıcı olarak silinir.",
      ],
    },
    userRights: {
      shortTitle: "Haklarınız ve DMCA",
      title: "Haklarınız ve Kaldırma Talepleri (DMCA)",
      intro: "StreamKeeper üzerindeki hesap verilerinizin kontrolü her zaman sizdedir:",
      bulletInspectBilling:
        "Aktif plan haklarınızı, kanal kota kullanımınızı ve son yükseltme siparişlerinizi doğrudan web uygulamasından inceleyebilirsiniz.",
      bulletInspectNoBilling:
        "Aktif deneme durumunuzu ve kanal kota kullanımınızı doğrudan web uygulamasından inceleyebilirsiniz.",
      bulletManage:
        "Hesabınıza bağlı izlenen kanalları ve kayıtları dilediğiniz zaman ekleyebilir, duraklatabilir veya silebilirsiniz.",
      bulletDelete:
        "Hesap → Gizlilik ve Verilerim üzerinden kişisel verilerinizin bir JSON kopyasını indirebilir, görünen adınızı düzenleyebilir veya onayınızı geri çekerek hesabınızı derhal kalıcı olarak silebilirsiniz. Yöneticiye iletilen talepler 2 iş günü içinde yanıtlanır.",
      bulletDmca:
        "Hızlı inceleme ve kaldırma için belirli kanal veya kayıt bağlantılarını içeren telif hakkı kaldırma (DMCA) bildirimleri gönderebilirsiniz.",
    },
    policyUpdates: {
      shortTitle: "Güncellemeler ve İletişim",
      title: "Politika Güncellemeleri ve Yönetici İletişimi",
      paragraphs: [
        "Bu Gizlilik Politikası, yeni özellikler veya hizmet iyileştirmeleri sunuldukça belirli aralıklarla güncellenebilir. Yürürlükteki güncel sürüm her zaman bu sayfada yayımlanır.",
        "Gizlilik soruları, eksiksiz hesap silme talepleri veya telif hakkı kaldırma bildirimleri için lütfen doğrudan StreamKeeper platform yöneticisiyle iletişime geçin.",
      ],
    },
  },
  relatedTitleBilling: "Hizmet Şartları ve Fiyatlandırmayı İnceleyin",
  relatedTitleNoBilling: "Hizmet Şartlarını İnceleyin",
  relatedDescBilling:
    "Adil kullanım kurallarını, içerik sahipliği ilkelerini ve mevcut abonelik planlarını inceleyin.",
  relatedDescNoBilling:
    "Adil kullanım kurallarını, deneme kotalarını ve içerik sahipliği ilkelerini inceleyin.",
};

export default trPrivacy;
