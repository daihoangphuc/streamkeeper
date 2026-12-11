import type { TermsLegalCopy } from "../types";

const ptTerms: TermsLegalCopy = {
  title: "Termos de Serviço",
  leadBilling:
    "Termos claros que abrangem o escopo do serviço, a responsabilidade por direitos autorais e os recursos de cada plano no StreamKeeper.",
  leadNoBilling:
    "Termos claros que abrangem o escopo do serviço, a responsabilidade por direitos autorais e os limites de uso justo no StreamKeeper.",
  highlights: {
    personal: {
      title: "Backups pessoais e de criadores",
      desc: "Arquivamento automatizado de transmissões públicas para fluxos pessoais e de criadores.",
    },
    limitsBilling: {
      title: "Limites de plano transparentes",
      desc: "Cotas de canais, duração do teste grátis de 7 dias e acesso à exportação em MP4 seguem claramente cada nível de plano.",
    },
    limitsNoBilling: {
      title: "Limites de uso transparentes",
      desc: "A cota de 2 canais e a janela de teste grátis de 7 dias mantêm a gravação automatizada confiável para todos os usuários.",
    },
    copyright: {
      title: "Respeito aos direitos autorais",
      desc: "Os usuários permanecem responsáveis pelos direitos legais sobre as transmissões arquivadas.",
    },
  },
  sections: {
    scope: {
      shortTitle: "Escopo e Aceitação",
      title: "Aceitação dos Termos e Escopo do Serviço",
      paragraphs: [
        "Ao criar uma conta, fazer login ou utilizar qualquer recurso do StreamKeeper, você concorda em ficar vinculado a estes Termos de Serviço.",
        "O StreamKeeper oferece ferramentas automatizadas de monitoramento de transmissões, gravação, reprodução online por streaming e download em MP4 para transmissões ao vivo publicamente acessíveis, apoiando backups pessoais e fluxos de arquivamento de criadores.",
        "Disponibilidade territorial: o StreamKeeper é operado a partir de infraestrutura na França (União Europeia) estritamente para usuários internacionais fora do Vietnã. O serviço não é oferecido, destinado nem disponibilizado a usuários localizados no Vietnã; o acesso a partir do Vietnã é tecnicamente restrito, e o uso de VPNs, proxies ou outros métodos para contornar restrições geográficas constitui violação destes Termos.",
      ],
    },
    accountSecurity: {
      shortTitle: "Segurança da Conta",
      title: "Responsabilidades de Conta e Segurança",
      intro: "Você é responsável por toda atividade realizada em sua conta:",
      bullets: [
        "Não compartilhe links privados de reprodução de vídeo nem sessões ativas com terceiros não autorizados.",
        "Não automatize a criação em massa de contas para contornar os limites do teste grátis de 7 dias ou abusar da capacidade compartilhada de gravação.",
        "Notifique um administrador imediatamente caso suspeite de acesso não autorizado à sua conta.",
      ],
    },
    userResponsibility: {
      shortTitle: "Direitos Autorais e DMCA",
      title: "Responsabilidade de Conteúdo e Direitos Autorais (DMCA)",
      paragraphs: [
        "Você permanece exclusivamente responsável pelos canais que acompanha e pela forma como as gravações arquivadas são utilizadas. O StreamKeeper atua estritamente como uma ferramenta automatizada de arquivamento orientada pela seleção do usuário.",
        "Você não deve usar o serviço para copiar, redistribuir ou monetizar conteúdo em violação às leis de direitos autorais, às regras das plataformas ou à legislação aplicável.",
        "Mediante o recebimento de uma notificação válida de remoção nos termos da DMCA, os administradores poderão desativar o monitoramento do canal e remover as gravações afetadas sem aviso prévio.",
      ],
    },
    plansBilling: {
      shortTitleBilling: "Planos e Cobrança",
      shortTitleNoBilling: "Cotas e Acesso",
      titleBilling: "Planos, Cotas e Cobrança",
      titleNoBilling: "Cotas de Uso e Período de Teste",
      introBilling:
        "Os limites de assinatura e os valores são publicados de forma transparente em nossa página de Preços:",
      introNoBilling:
        "Para manter a gravação automatizada de transmissões ao vivo estável em infraestrutura compartilhada, cada conta segue limites claros de uso:",
      bulletsBilling: [
        "Teste Grátis de 7 Dias ($0 / 7 dias): até 2 canais monitorados durante os primeiros 7 dias com reprodução online no navegador; download em MP4 não incluído.",
        "Pro ($5.99/mês): até 10 canais monitorados, downloads ilimitados em MP4 e gravação prioritária em qualidade original 1080p60.",
        "Studio ($14.99/mês): até 35 canais monitorados (limite de estabilidade), além de todos os recursos do plano Pro, fila prioritária de exportação e suporte prioritário.",
        "Pagamento global: pagamentos em USD e faturas fiscais são processados com segurança pela Polar.sh (Merchant of Record). Os benefícios do plano são ativados automaticamente após a confirmação verificada do pagamento.",
        "Expiração e renovação: quando o teste de 7 dias ou um plano pago expira ou é revogado, a gravação automatizada de canais é pausada automaticamente, enquanto as gravações existentes permanecem disponíveis para visualização online dentro da janela de retenção. Renove ou faça upgrade a qualquer momento para retomar.",
      ],
      bulletsNoBilling: [
        "Acesso Grátis por 7 Dias: novas contas podem monitorar até 2 canais automaticamente, assistir às gravações online no navegador e exportar arquivos MP4 durante a janela inicial de 7 dias.",
        "Após 7 dias: o monitoramento automatizado de canais e novas exportações em MP4 são pausados automaticamente para preservar a capacidade dos servidores, enquanto as gravações existentes permanecem disponíveis para visualização online dentro da janela de retenção.",
        "Atualizações futuras: quaisquer níveis adicionais ou cotas ampliadas introduzidos posteriormente serão comunicados com clareza antes de entrarem em vigor.",
      ],
    },
    fairUse: {
      shortTitle: "Uso Justo e Limites",
      title: "Uso Justo e Proteção do Serviço",
      intro:
        "Para manter a gravação confiável para todos os usuários, o StreamKeeper aplica salvaguardas de uso justo:",
      bullets: [
        "Limites razoáveis de requisições e limite de até 5 pedidos pendentes simultâneos não expirados por usuário.",
        "Proibição de ataques de negação de serviço, varredura de vulnerabilidades, abuso de exportação ou falsificação de confirmações de pagamento.",
        "Tarefas de exportação em MP4 podem entrar em fila de forma equitativa durante períodos de pico de carga.",
      ],
      bulletsNoBilling: [
        "Limites razoáveis de taxa de requisições para manter a gravação automatizada confiável para todos.",
        "Proibição de ataques de negação de serviço, varredura de vulnerabilidades ou abuso de exportação automatizada.",
        "Tarefas de exportação em MP4 podem entrar em fila de forma equitativa durante períodos de pico de carga.",
      ],
    },
    availability: {
      shortTitle: "Disponibilidade e Isenção",
      title: "Disponibilidade do Serviço e Isenção de Responsabilidade",
      paragraphs: [
        'O serviço é fornecido "no estado em que se encontra" ("as-is"). Embora operemos servidores de gravação redundantes e tentativas automáticas de reconexão para maximizar a confiabilidade, não é possível garantir gravação ininterrupta caso plataformas de streaming de origem alterem protocolos ou sofram interrupções.',
        "Na máxima extensão permitida por lei, o StreamKeeper não se responsabiliza por danos indiretos resultantes de trechos de transmissão não gravados ou de limpezas programadas de retenção.",
      ],
    },
    enforcement: {
      shortTitle: "Aplicação e Atualizações",
      title: "Aplicação e Atualizações Destes Termos",
      paragraphs: [
        "Os administradores reservam-se o direito de suspender, restringir ou encerrar contas que violem materialmente estes termos, falsifiquem transações de cobrança ou ameacem a estabilidade da plataforma.",
        "Estes Termos de Serviço podem ser revisados periodicamente para refletir novos recursos ou regras operacionais. O uso contínuo do StreamKeeper constitui aceitação da versão mais recente publicada.",
      ],
      paragraphsNoBilling: [
        "Os administradores reservam-se o direito de suspender, restringir ou encerrar contas que violem materialmente estes termos, abusem da capacidade compartilhada de gravação ou ameacem a estabilidade da plataforma.",
        "Estes Termos de Serviço podem ser revisados periodicamente para refletir novos recursos ou regras operacionais. Quando ocorrerem alterações relevantes no tratamento de dados, solicitaremos um novo consentimento explícito.",
      ],
    },
  },
  relatedTitleBilling: "Privacidade e planos",
  relatedTitleNoBilling: "Saiba mais sobre sua privacidade",
  relatedDescBilling:
    "Saiba como o StreamKeeper protege sua sessão e compare nossos planos Teste Grátis de 7 Dias, Pro e Studio.",
  relatedDescNoBilling:
    "Saiba como o StreamKeeper protege sua sessão de login e mantém os dados de cada conta isolados.",
};

export default ptTerms;
