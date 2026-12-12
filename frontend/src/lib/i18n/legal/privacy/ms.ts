import type { PrivacyLegalCopy } from "../types";

const msPrivacy: PrivacyLegalCopy = {
  title: "Dasar Privasi",
  lead: "StreamKeeper hanya mengumpul maklumat akaun yang penting, melindungi sesi log masuk anda, dan memastikan data setiap pengguna kekal peribadi.",
  highlights: [
    {
      title: "Sesi selamat",
      desc: "Sesi Google disulitkan dengan selamat tanpa menyimpan kata laluan atau token sensitif dalam pelayar anda.",
    },
    {
      title: "Data peribadi mengikut akaun",
      desc: "Saluran yang dipantau dan rakaman diasingkan secara ketat bagi setiap akaun.",
    },
    {
      title: "Tiada penjualan data",
      desc: "Hanya butiran identiti asas (e-mel, nama, avatar) digunakan untuk mengendalikan akaun anda.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Skop & Data Dikumpul",
      title: "Skop & Maklumat yang Kami Kumpul",
      intro:
        "Dasar Privasi ini terpakai kepada pelawat dan pengguna antarabangsa berkelayakan yang mengakses StreamKeeper dari luar Vietnam. Perkhidmatan ini tidak ditawarkan di Vietnam dan tidak mengumpul data peribadi secara sedar daripada pengguna yang berada di Vietnam. Kami hanya mengumpul data peribadi asas yang benar-benar diperlukan untuk mengendalikan platform ini dengan selamat (tidak pernah mengumpul data peribadi sensitif atau profil pengiklanan tingkah laku):",
      bulletGoogle:
        "Profil akaun Google: alamat e-mel, nama paparan dan gambar profil yang digunakan untuk mencipta dan mengenal pasti akaun anda.",
      bulletActivity:
        "Aktiviti ruang kerja: saluran strim langsung yang dipantau, keutamaan rakaman, sejarah tangkapan dan rakaman yang dipautkan kepada akaun anda.",
      bulletBilling:
        "Rekod pesanan pengebilan: kod pesanan pembayaran, peringkat pelan yang dipilih, kitaran pengebilan dan rujukan transaksi apabila anda memulakan naik taraf. StreamKeeper tidak pernah mengumpul atau menyimpan nombor kad kredit, kod CVV atau kata laluan perbankan.",
      bulletTech:
        "Log teknikal asas: alamat IP, jenis pelayar dan diagnostik akses bagi pencegahan penyalahgunaan serta penyelesaian masalah.",
    },
    dataUsage: {
      shortTitle: "Cara Kami Menggunakan Data",
      title: "Cara Kami Menggunakan Maklumat yang Dikumpul",
      intro:
        "Maklumat yang dikumpul digunakan semata-mata untuk menyediakan dan melindungi perkhidmatan:",
      bulletAuthBilling:
        "Mengesahkan sesi dengan selamat dan menguatkuasakan had langganan anda (Percubaan Percuma, Pro, Studio).",
      bulletAuthNoBilling:
        "Mengesahkan sesi dengan selamat dan menguatkuasakan kuota penggunaan akaun anda.",
      bulletCore:
        "Memantau status siaran, merakam strim langsung, menyediakan main balik dalam talian dan menjana muat turun MP4 bagi saluran yang anda konfigurasikan.",
      bulletBillingVerify:
        "Mengesahkan dan mengaktifkan naik taraf pelan yang sah dengan tepat serta mencegah transaksi berganda.",
      bulletProtect:
        "Melindungi infrastruktur sistem daripada spam automatik dan akses tanpa kebenaran.",
    },
    sessionIsolation: {
      shortTitle: "Sesi & Pengasingan",
      title: "Keselamatan Sesi & Privasi Akaun",
      paragraphs: [
        "Apabila anda log masuk menggunakan Google, sesi anda dilindungi dengan kuki selamat yang disulitkan dan diuruskan di bahagian pelayan.",
        "Tiada kata laluan atau bukti kelayakan sensitif disimpan dalam storan tempatan pelayar, sekali gus meminimumkan risiko pendedahan akaun.",
        "Saluran yang dipantau dan rakaman yang disimpan dihadkan secara ketat kepada akaun anda sahaja, manakala pautan main balik video akan tamat tempoh secara automatik bagi mencegah perkongsian tanpa kebenaran.",
        "Pentadbir platform hanya memeriksa saluran atau rakaman ruang kerja dalam mod baca sahaja apabila memberikan sokongan teknikal atau melaksanakan permintaan DMCA/pematuhan yang sah, dengan setiap akses direkodkan untuk akauntabiliti audit.",
      ],
    },
    thirdParties: {
      shortTitle: "Pemproses Pihak Ketiga",
      title: "Penyedia Infrastruktur Penting",
      intro:
        "StreamKeeper tidak pernah menjual, menyewakan atau memperdagangkan maklumat peribadi anda untuk tujuan pengiklanan. Data hanya mengalir melalui infrastruktur penting yang diperlukan untuk menjalankan perkhidmatan:",
      bulletGoogle:
        "Google Identity Services: mengesahkan akaun Google anda apabila anda memilih untuk log masuk.",
      bulletNetwork:
        "Infrastruktur keselamatan awan EU & global: pelayan utama akaun dan aplikasi dihoskan di Perancis (Kesatuan Eropah), dilindungi dan dihantar melalui rangkaian pinggir global Cloudflare dengan penyulitan TLS dan AES-256-GCM.",
      bulletAds:
        "Rakan pengiklanan & tajaan terpencil (sandbox): untuk mengekalkan StreamKeeper percuma tanpa langganan berbayar, halaman ruang kerja terpilih mungkin memaparkan sepanduk iklan terpencil. Iklan menggunakan penghantaran kontekstual tanpa kuki secara lalai tanpa akses kepada sesi akaun anda, dan anda boleh menukar keutamaan kuki iklan bila-bila masa melalui Akaun → Privasi & Data Saya.",
      bulletPayment:
        "Rakan pengesahan pembayaran (semasa menaik taraf): hanya menerima kod pesanan dan amaun yang diperlukan untuk mengesahkan naik taraf.",
    },
    retention: {
      shortTitle: "Penyimpanan & Pembersihan",
      title: "Penyimpanan Rakaman & Pembersihan Automatik",
      paragraphs: [
        "Rakaman yang diarkibkan disimpan pada storan awan terurus mengikut dasar penyimpanan platform yang berkuat kuasa (lalai 7 hari). Eksport MP4 sementara yang tamat tempoh, rakaman yang melepasi tempoh penyimpanan, serta akaun percubaan percuma tamat tempoh yang tidak aktif (selepas 30 hari dari tarikh tamat tempoh) akan dibersihkan secara automatik.",
        "Apabila anda memadamkan rakaman, membuang saluran, atau memadamkan akaun anda melalui Akaun → Privasi & Data Saya, data peribadi dan pautan pemilikan anda akan dialih keluar serta-merta; fail storan asas akan dipadamkan secara kekal sebaik sahaja tiada lagi akaun lain yang merujuknya.",
      ],
    },
    userRights: {
      shortTitle: "Hak Anda & DMCA",
      title: "Hak Anda & Permintaan Penurunan (DMCA)",
      intro: "Anda kekal memegang kawalan penuh ke atas data akaun anda di StreamKeeper:",
      bulletInspectBilling:
        "Menyemak kelayakan pelan aktif anda, penggunaan kuota saluran dan pesanan naik taraf terkini secara terus dalam aplikasi web.",
      bulletInspectNoBilling:
        "Menyemak status percubaan aktif anda dan penggunaan kuota saluran secara terus dalam aplikasi web.",
      bulletManage:
        "Menambah, menjeda atau memadamkan saluran yang dipantau dan rakaman yang dipautkan kepada akaun anda pada bila-bila masa.",
      bulletDelete:
        "Muat turun salinan JSON data peribadi anda, sunting nama paparan anda, atau tarik balik persetujuan dan padamkan akaun anda secara kekal serta-merta melalui Akaun → Privasi & Data Saya. Permintaan kepada pentadbir akan diakui terima dalam tempoh 2 hari bekerja.",
      bulletDmca:
        "Menghantar notis penurunan hak cipta (DMCA) berserta pautan saluran atau rakaman khusus untuk semakan dan pembuangan segera.",
    },
    policyUpdates: {
      shortTitle: "Kemas Kini & Hubungi",
      title: "Kemas Kini Dasar & Hubungi Pentadbir",
      paragraphs: [
        "Dasar Privasi ini mungkin dikemas kini secara berkala apabila ciri baharu atau penambahbaikan perkhidmatan diperkenalkan. Versi berkuat kuasa terkini sentiasa diterbitkan di halaman ini.",
        "Untuk pertanyaan privasi, permohonan pemadaman penuh akaun atau notis penurunan hak cipta, sila hubungi pentadbir platform StreamKeeper secara terus.",
      ],
    },
  },
  relatedTitleBilling: "Terokai Terma dan Harga",
  relatedTitleNoBilling: "Terokai Terma Perkhidmatan",
  relatedDescBilling:
    "Semak garis panduan penggunaan saksama, peraturan pemilikan kandungan dan peringkat langganan yang tersedia.",
  relatedDescNoBilling:
    "Semak garis panduan penggunaan saksama, kuota percubaan dan peraturan pemilikan kandungan.",
};

export default msPrivacy;
