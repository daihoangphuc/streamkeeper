import type { LandingCopy } from "./types";

const jaLanding: LandingCopy = {
  workspaceAdmin: "管理コンソールを開く",
  workspaceUser: "チャンネルを管理",
  heroEyebrow: "ライブ配信の自動アーカイブ",
  heroTitle: "あらゆるライブ配信を自動で録画。一瞬も逃しません。",
  heroDescription:
    "TikTok Live チャンネルを 24/7 で監視し、配信開始と同時にオリジナル画質で自動録画。ブラウザでそのまま視聴でき、必要なときに MP4 でダウンロードできます — サーバー構築は不要です。",
  ctaStartTrial: "7日間の無料トライアルを始める",
  ctaViewPricing: "料金プランを見る",
  ctaSignIn: "ログイン",
  stat1Desc: "鮮明なオリジナル画質",
  stat2Title: "視聴 & MP4",
  stat2Desc: "オンライン視聴もダウンロードも",
  stat3Desc: "常時稼働の配信検知",
  flowAria: "自動録画ワークフロー",
  flowTitle: "自動録画フロー",
  flowStatus: "24/7 常時稼働",
  flowMetricFreeTrial: "7日間無料",
  pipelineStages: [
    {
      title: "配信検知",
      subtitle: "配信ステータスを自動でチェック",
      badge: "自動",
      metric: "24/7",
    },
    {
      title: "自動録画",
      subtitle: "配信が始まった瞬間に録画を開始",
      badge: "録画",
      metric: "1080p60",
    },
    {
      title: "オンライン再生",
      subtitle: "スマホでもPCでもスムーズに再生",
      badge: "視聴",
      metric: "全デバイス",
    },
    {
      title: "MP4 ダウンロード",
      subtitle: "オリジナル画質のまま鮮明に書き出し",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "ご利用の流れ",
  howSubtitle: "一度設定するだけで、監視からアーカイブまで全自動で配信を記録します。",
  steps: [
    {
      title: "監視チャンネルを追加",
      desc: "ハンドル名を入力するか、「ディスカバリー」からクリエイターを選んで自動監視を開始します。",
    },
    {
      title: "自動で検知して録画",
      desc: "StreamKeeper が 24/7 で配信状況を監視し、ライブ開始と同時にオリジナル画質で録画します。",
    },
    {
      title: "オンライン視聴・MP4 ダウンロード",
      desc: "PC やスマホのブラウザで快適に視聴でき、Pro プランならワンクリックで MP4 をダウンロードできます。",
    },
  ],
  step3DescNoBilling:
    "PC やスマホのブラウザで快適に視聴でき、ワンクリックで MP4 ファイルをダウンロードできます。",
  capabilitiesTitle: "確実なライブアーカイブのための設計",
  capabilitiesSubtitle:
    "配信検知からブラウザ再生、MP4 ダウンロードまで、すべてが自動で完結します。",
  capabilities: [
    {
      title: "オリジナル 1080p60 録画品質",
      desc: "配信元から利用可能な最高解像度とクリアな音声をそのまま保存します。",
    },
    {
      title: "自動クラウド保存",
      desc: "録画データはチャンネルごとに自動で保存・整理。サーバー構築や専門的な設定は一切不要です。",
    },
    {
      title: "アカウント別のプライベート空間",
      desc: "登録チャンネルや保存動画はアカウントごとに完全分離。Google ログインで安全かつスピーディに利用できます。",
    },
    {
      title: "PC・モバイルに完全対応",
      desc: "すべての画面と動画プレーヤーがスマホ・タブレット・PC に最適化。ライト／ダークモードにも対応しています。",
    },
  ],
  pricingTitle: "利用規模に合わせて選べるプラン",
  pricingSubtitle:
    "2 チャンネル監視を 7 日間無料でお試しいただけます。継続録画や MP4 ダウンロードが必要なときは、いつでも Pro・Studio へアップグレード可能です。",
  pricingCompare: "すべての機能を比較",
  choosePlan: "{plan}を選ぶ",
  planPreviews: [
    {
      id: "free",
      name: "無料トライアル",
      period: "/ 7日間",
      summary: "7日間トライアル · 2チャンネル",
      bullets: [
        "7日間 24/7 オリジナル画質で自動録画",
        "カード登録不要・あらゆるデバイスで快適再生",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ 月",
      summary: "10チャンネル + MP4 書き出し無制限",
      bullets: ["MP4 ダウンロード無制限", "1080p60 優先録画品質"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ 月",
      summary: "35チャンネル + 優先 MP4 キュー",
      bullets: ["エージェンシー・編集チーム向け", "Pro の全機能に加え、優先サポートを提供"],
    },
  ],
  freeCtaEyebrow: "7日間無料アクセス · カード登録不要",
  freeCtaTitle: "今すぐライブ自動録画を始めましょう",
  freeCtaDesc:
    "Google でログインするだけで、2 チャンネルを 7 日間 24/7 自動監視。ブラウザでの快適な視聴とオリジナル画質の MP4 ダウンロードを体験できます。",
};

export default jaLanding;
