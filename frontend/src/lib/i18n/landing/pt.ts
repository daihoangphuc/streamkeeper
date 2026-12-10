import type { LandingCopy } from "./types";

const ptLanding: LandingCopy = {
  workspaceAdmin: "Abrir console",
  workspaceUser: "Gerenciar canais",
  heroEyebrow: "Arquivamento automático de transmissões",
  heroTitle: "Grave cada live automaticamente, sem perder um único frame.",
  heroDescription:
    "Monitore canais do TikTok Live 24/7, grave automaticamente na qualidade original assim que entrarem ao vivo, assista direto no navegador e baixe arquivos MP4 quando precisar — sem configurar servidores.",
  ctaStartTrial: "Iniciar teste grátis de 7 dias",
  ctaViewPricing: "Ver planos",
  ctaSignIn: "Entrar",
  stat1Desc: "Qualidade original nítida",
  stat2Title: "Assistir e MP4",
  stat2Desc: "Assista online ou faça download",
  stat3Desc: "Detecção de live sempre ativa",
  flowAria: "Fluxo de gravação automática",
  flowTitle: "Fluxo de Gravação Automática",
  flowStatus: "Sempre ativo 24/7",
  flowMetricFreeTrial: "7 dias grátis",
  pipelineStages: [
    {
      title: "Detecção ao Vivo",
      subtitle: "Verificação automática de status ao vivo",
      badge: "Auto",
      metric: "24/7",
    },
    {
      title: "Gravação Automática",
      subtitle: "Começa a gravar assim que a live inicia",
      badge: "Gravar",
      metric: "1080p60",
    },
    {
      title: "Reprodução Online",
      subtitle: "Streaming fluido no celular e no computador",
      badge: "Assistir",
      metric: "Qualquer tela",
    },
    {
      title: "Download MP4",
      subtitle: "Exporte vídeos nítidos na qualidade original",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "Como funciona",
  howSubtitle:
    "Configure uma vez e deixe o monitoramento e o arquivamento automáticos cuidarem de cada transmissão.",
  steps: [
    {
      title: "Adicione canais para monitorar",
      desc: "Digite o @ do perfil ou escolha criadores em Explorar para iniciar o monitoramento automático.",
    },
    {
      title: "Detecte e grave automaticamente",
      desc: "O StreamKeeper monitora o status ao vivo 24/7 e inicia a gravação em qualidade original assim que o criador entra no ar.",
    },
    {
      title: "Assista online ou baixe em MP4",
      desc: "Assista com fluidez no navegador pelo computador ou celular e baixe arquivos MP4 com um clique no plano Pro.",
    },
  ],
  step3DescNoBilling:
    "Assista com fluidez no navegador pelo computador ou celular e baixe arquivos MP4 com um clique.",
  capabilitiesTitle: "Feito para arquivamento confiável de lives",
  capabilitiesSubtitle:
    "Da detecção ao vivo à reprodução fluida no navegador e downloads em MP4, tudo funciona automaticamente.",
  capabilities: [
    {
      title: "Qualidade original de captura 1080p60",
      desc: "Preserva a maior resolução de imagem e clareza de áudio disponíveis diretamente da transmissão.",
    },
    {
      title: "Armazenamento automático na nuvem",
      desc: "As gravações são salvas e organizadas automaticamente por canal — sem servidores nem configuração técnica.",
    },
    {
      title: "Espaço privado por conta",
      desc: "Canais e vídeos salvos permanecem estritamente privados na sua conta, com login rápido e seguro via Google.",
    },
    {
      title: "Feito para desktop e mobile",
      desc: "Todas as telas e o player de vídeo se adaptam perfeitamente a celulares, tablets e computadores nos modos claro e escuro.",
    },
  ],
  pricingTitle: "Escolha o plano ideal para o seu volume",
  pricingSubtitle:
    "Teste grátis por 7 dias com 2 canais monitorados e faça upgrade para Pro ou Studio quando quiser para gravação contínua e downloads em MP4.",
  pricingCompare: "Comparar todos os recursos",
  choosePlan: "Escolher {plan}",
  planPreviews: [
    {
      id: "free",
      name: "Teste Grátis",
      period: "/ 7 dias",
      summary: "Teste de 7 dias · 2 canais",
      bullets: [
        "Gravação 24/7 em qualidade original por 7 dias",
        "Reprodução online fluida em qualquer dispositivo, sem cartão",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ mês",
      summary: "10 canais + Exportação MP4 ilimitada",
      bullets: ["Downloads de MP4 ilimitados", "Qualidade prioritária de gravação 1080p60"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ mês",
      summary: "35 canais + Fila prioritária de MP4",
      bullets: ["Feito para agências e editores", "Todos os recursos Pro mais suporte prioritário"],
    },
  ],
  freeCtaEyebrow: "Acesso grátis por 7 dias · Sem cartão",
  freeCtaTitle: "Comece a gravar lives automaticamente hoje",
  freeCtaDesc:
    "Entre com o Google para monitorar 2 canais automaticamente 24/7 por 7 dias, assistir com fluidez no navegador e baixar vídeos MP4 em qualidade original.",
};

export default ptLanding;
