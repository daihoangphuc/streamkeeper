import type { PrivacyLegalCopy } from "../types";

const ptPrivacy: PrivacyLegalCopy = {
  title: "Política de Privacidade",
  lead: "O StreamKeeper coleta apenas informações essenciais da conta, protege suas sessões de login e mantém os dados de cada usuário privados.",
  highlights: [
    {
      title: "Sessões seguras",
      desc: "As sessões do Google são criptografadas com segurança, sem armazenar senhas nem tokens sensíveis no navegador.",
    },
    {
      title: "Dados privados por conta",
      desc: "Os canais monitorados e as gravações são estritamente isolados por conta.",
    },
    {
      title: "Sem venda de dados",
      desc: "Apenas dados básicos de identidade (e-mail, nome e avatar) são utilizados para operar sua conta.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Escopo e Dados Coletados",
      title: "Escopo e Informações que Coletamos",
      intro:
        "Esta Política de Privacidade aplica-se a visitantes e usuários internacionais elegíveis que acessam o StreamKeeper fora do Vietnã. O serviço não é oferecido no Vietnã e não coleta conscientemente dados pessoais de usuários localizados no Vietnã. Coletamos apenas dados pessoais básicos estritamente necessários para operar a plataforma com segurança (nunca dados pessoais sensíveis nem perfis de publicidade comportamental):",
      bulletGoogle:
        "Perfil da conta Google: endereço de e-mail, nome de exibição e foto de perfil usados para criar e identificar sua conta.",
      bulletActivity:
        "Atividade do espaço de trabalho: canais de transmissão ao vivo monitorados, preferências de gravação, histórico de capturas e gravações vinculadas à sua conta.",
      bulletBilling:
        "Registros de pedidos de cobrança: código do pedido de pagamento, plano selecionado, ciclo de cobrança e referência da transação quando você inicia um upgrade. O StreamKeeper nunca coleta nem armazena números de cartão de crédito, códigos CVV ou senhas bancárias.",
      bulletTech:
        "Registros técnicos básicos: endereço IP, tipo de navegador e diagnósticos de acesso para prevenção de abusos e solução de problemas.",
    },
    dataUsage: {
      shortTitle: "Como Usamos os Dados",
      title: "Como Usamos as Informações Coletadas",
      intro:
        "As informações coletadas são utilizadas estritamente para fornecer e proteger o serviço:",
      bulletAuthBilling:
        "Autenticar sessões com segurança e aplicar os limites da sua assinatura (Teste Gratuito, Pro, Studio).",
      bulletAuthNoBilling:
        "Autenticar sessões com segurança e aplicar as cotas de uso da sua conta.",
      bulletCore:
        "Monitorar o status de transmissão, gravar transmissões ao vivo, disponibilizar reprodução on-line e gerar downloads em MP4 para os canais configurados por você.",
      bulletBillingVerify:
        "Verificar e ativar upgrades de plano válidos com precisão e evitar transações duplicadas.",
      bulletProtect:
        "Proteger a infraestrutura do sistema contra spam automatizado e acessos não autorizados.",
    },
    sessionIsolation: {
      shortTitle: "Sessões e Isolamento",
      title: "Segurança de Sessão e Privacidade da Conta",
      paragraphs: [
        "Quando você entra com o Google, sua sessão é protegida por cookies seguros e criptografados gerenciados no servidor.",
        "Nenhuma senha ou credencial sensível é armazenada no armazenamento local do navegador, minimizando a exposição da conta.",
        "Os canais monitorados e as gravações salvas ficam estritamente restritos à sua conta, e os links de reprodução de vídeo expiram automaticamente para impedir compartilhamentos não autorizados.",
        "Os administradores da plataforma só inspecionam canais ou gravações do espaço de trabalho em modo somente leitura ao prestar suporte técnico ou cumprir solicitações válidas de DMCA/conformidade, com cada acesso registrado para fins de auditoria.",
      ],
    },
    thirdParties: {
      shortTitle: "Processadores Terceirizados",
      title: "Provedores de Infraestrutura Essenciais",
      intro:
        "O StreamKeeper nunca vende, aluga ou negocia suas informações pessoais para fins publicitários. Os dados trafegam apenas pela infraestrutura essencial necessária para o funcionamento do serviço:",
      bulletGoogle:
        "Google Identity Services: autentica sua conta Google quando você opta por fazer login.",
      bulletNetwork:
        "Infraestrutura de segurança em nuvem da UE e global: os servidores principais de conta e de aplicação estão hospedados na França (União Europeia), protegidos e entregues por meio da rede de borda global da Cloudflare com criptografia TLS e AES-256-GCM.",
      bulletAds:
        "Parceiros de publicidade e patrocínio em sandbox: para manter o StreamKeeper gratuito sem assinaturas pagas, páginas selecionadas do workspace podem exibir banners isolados em sandbox. Os anúncios usam entrega contextual sem cookies por padrão, sem acesso à sessão da sua conta, e você pode alterar suas preferências de cookies de anúncios a qualquer momento em Conta → Privacidade e Meus Dados.",
      bulletPayment:
        "Parceiros de verificação de pagamento (ao fazer upgrade): recebem apenas o código do pedido e o valor necessários para confirmar o upgrade.",
    },
    retention: {
      shortTitle: "Retenção e Limpeza",
      title: "Retenção de Gravações e Limpeza Automática",
      paragraphs: [
        "As gravações arquivadas são armazenadas em armazenamento em nuvem gerenciado de acordo com as políticas de retenção vigentes da plataforma (padrão de 7 dias). Exportações temporárias em MP4 expiradas, gravações além do período de retenção e contas de teste gratuito expiradas e inativas (após 30 dias do vencimento) são excluídas automaticamente.",
        "Quando você exclui uma gravação, remove um canal ou exclui sua conta em Conta → Privacidade e Meus Dados, seus dados pessoais e vínculos de propriedade são removidos imediatamente; os arquivos subjacentes no armazenamento são excluídos permanentemente assim que nenhuma conta continuar fazendo referência a eles.",
      ],
    },
    userRights: {
      shortTitle: "Seus Direitos e DMCA",
      title: "Seus Direitos e Solicitações de Remoção (DMCA)",
      intro: "Você mantém o controle total sobre os dados da sua conta no StreamKeeper:",
      bulletInspectBilling:
        "Consultar diretamente no aplicativo web os benefícios do seu plano ativo, o uso da cota de canais e os pedidos de upgrade recentes.",
      bulletInspectNoBilling:
        "Consultar diretamente no aplicativo web o status do seu período de teste ativo e o uso da cota de canais.",
      bulletManage:
        "Adicionar, pausar ou excluir a qualquer momento canais monitorados e gravações vinculados à sua conta.",
      bulletDelete:
        "Baixar uma cópia em JSON dos seus dados pessoais, editar seu nome de exibição ou revogar o consentimento e excluir permanentemente sua conta imediatamente em Conta → Privacidade e Meus Dados. As solicitações enviadas ao administrador são acusadas em até 2 dias úteis.",
      bulletDmca:
        "Enviar notificações de remoção por direitos autorais (DMCA) com links específicos de canais ou gravações para análise e remoção ágeis.",
    },
    policyUpdates: {
      shortTitle: "Atualizações e Contato",
      title: "Atualizações da Política e Contato do Administrador",
      paragraphs: [
        "Esta Política de Privacidade pode ser atualizada periodicamente à medida que novos recursos ou melhorias no serviço forem introduzidos. A versão vigente atual estará sempre publicada nesta página.",
        "Para dúvidas sobre privacidade, solicitações de exclusão completa de conta ou notificações de remoção por direitos autorais, entre em contato diretamente com o administrador da plataforma StreamKeeper.",
      ],
    },
  },
  relatedTitleBilling: "Explorar Termos e Preços",
  relatedTitleNoBilling: "Explorar Termos de Serviço",
  relatedDescBilling:
    "Consulte as diretrizes de uso justo, as regras de propriedade de conteúdo e os planos de assinatura disponíveis.",
  relatedDescNoBilling:
    "Consulte as diretrizes de uso justo, as cotas de teste e as regras de propriedade de conteúdo.",
};

export default ptPrivacy;
