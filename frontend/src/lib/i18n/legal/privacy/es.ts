import type { PrivacyLegalCopy } from "../types";

const esPrivacy: PrivacyLegalCopy = {
  title: "Política de Privacidad",
  lead: "StreamKeeper recopila únicamente la información esencial de la cuenta, protege tus sesiones de inicio de sesión y mantiene privados los datos de cada usuario.",
  highlights: [
    {
      title: "Sesiones seguras",
      desc: "Las sesiones de Google están cifradas de forma segura sin almacenar contraseñas ni tokens confidenciales en tu navegador.",
    },
    {
      title: "Datos privados por cuenta",
      desc: "Los canales monitoreados y las grabaciones están estrictamente separados por cuenta.",
    },
    {
      title: "Sin venta de datos",
      desc: "Solo se utilizan datos básicos de identidad (correo electrónico, nombre y avatar) para operar tu cuenta.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Alcance y datos recopilados",
      title: "Alcance e información que recopilamos",
      intro:
        "Esta Política de Privacidad se aplica a los visitantes y usuarios internacionales elegibles que acceden a StreamKeeper desde fuera de Vietnam. El servicio no se ofrece en Vietnam y no recopila a sabiendas datos personales de usuarios ubicados en Vietnam. Recopilamos únicamente los datos personales básicos estrictamente necesarios para operar la plataforma de manera segura (nunca datos personales sensibles ni perfiles de publicidad conductual):",
      bulletGoogle:
        "Perfil de la cuenta de Google: dirección de correo electrónico, nombre visible y foto de perfil utilizados para crear e identificar tu cuenta.",
      bulletActivity:
        "Actividad del espacio de trabajo: canales de transmisión en vivo monitoreados, preferencias de grabación, historial de capturas y grabaciones vinculadas a tu cuenta.",
      bulletBilling:
        "Registros de pedidos de facturación: código de pedido de pago, plan seleccionado, ciclo de facturación y referencia de transacción cuando inicias una mejora de plan. StreamKeeper nunca recopila ni almacena números de tarjetas de crédito, códigos CVV ni contraseñas bancarias.",
      bulletTech:
        "Registros técnicos básicos: dirección IP, tipo de navegador y diagnósticos de acceso para la prevención de abusos y la resolución de problemas.",
    },
    dataUsage: {
      shortTitle: "Uso de los datos",
      title: "Cómo utilizamos la información recopilada",
      intro:
        "La información recopilada se utiliza estrictamente para prestar y proteger el servicio:",
      bulletAuthBilling:
        "Autenticar sesiones de forma segura y aplicar los límites de tu suscripción (Prueba gratuita, Pro, Studio).",
      bulletAuthNoBilling:
        "Autenticar sesiones de forma segura y aplicar las cuotas de uso de tu cuenta.",
      bulletCore:
        "Supervisar el estado de transmisión, grabar transmisiones en vivo, ofrecer reproducción en línea y generar descargas en MP4 para los canales que hayas configurado.",
      bulletBillingVerify:
        "Verificar y activar con precisión las mejoras de plan válidas y prevenir transacciones duplicadas.",
      bulletProtect:
        "Proteger la infraestructura del sistema contra el spam automatizado y el acceso no autorizado.",
    },
    sessionIsolation: {
      shortTitle: "Sesiones y aislamiento",
      title: "Seguridad de sesiones y privacidad de la cuenta",
      paragraphs: [
        "Cuando inicias sesión con Google, tu sesión se protege mediante cookies seguras y cifradas administradas por el servidor.",
        "No se almacena ninguna contraseña ni credencial confidencial en el almacenamiento local del navegador, lo que reduce al mínimo la exposición de la cuenta.",
        "Los canales monitoreados y las grabaciones guardadas están estrictamente restringidos a tu cuenta, y los enlaces de reproducción de video caducan automáticamente para evitar el uso compartido no autorizado.",
        "Los administradores de la plataforma solo inspeccionan los canales o grabaciones del espacio de trabajo en modo de solo lectura cuando brindan soporte técnico o atienden solicitudes válidas de DMCA o cumplimiento normativo, registrando cada acceso con fines de auditoría y rendición de cuentas.",
      ],
    },
    thirdParties: {
      shortTitle: "Proveedores externos",
      title: "Proveedores de infraestructura esenciales",
      intro:
        "StreamKeeper nunca vende, alquila ni comercializa tu información personal con fines publicitarios. Los datos solo circulan a través de la infraestructura esencial necesaria para operar el servicio:",
      bulletGoogle:
        "Google Identity Services: autentica tu cuenta de Google cuando decides iniciar sesión.",
      bulletNetwork:
        "Infraestructura de seguridad en la nube de la UE y global: los servidores principales de cuentas y aplicaciones están alojados en Francia (Unión Europea), protegidos y entregados a través de la red perimetral global de Cloudflare con cifrado TLS y AES-256-GCM.",
      bulletAds:
        "Socios de publicidad y patrocinio en entorno aislado: para mantener StreamKeeper gratuito sin suscripciones de pago, algunas páginas del espacio de trabajo pueden mostrar anuncios en banners aislados (sandbox). De forma predeterminada los anuncios se entregan en modo contextual sin cookies y sin acceso a tu sesión, y puedes cambiar tus preferencias en cualquier momento desde Cuenta → Privacidad y Mis Datos.",
      bulletPayment:
        "Socios de verificación de pagos (al mejorar de plan): reciben únicamente el código de pedido y el importe necesarios para confirmar la mejora.",
    },
    retention: {
      shortTitle: "Retención y limpieza",
      title: "Retención de grabaciones y limpieza automática",
      paragraphs: [
        "Las grabaciones archivadas se almacenan en almacenamiento en la nube administrado conforme a las políticas de retención vigentes de la plataforma (7 días de forma predeterminada). Las exportaciones temporales de MP4 caducadas, las grabaciones que superen el plazo de retención y las cuentas inactivas con prueba gratuita vencida (transcurridos 30 días desde su vencimiento) se eliminan automáticamente.",
        "Cuando eliminas una grabación, quitas un canal o eliminas tu cuenta desde Cuenta → Privacidad y mis datos, tus datos personales y vínculos de propiedad se eliminan de inmediato; los archivos subyacentes en el almacenamiento se eliminan de forma permanente una vez que ninguna otra cuenta hace referencia a ellos.",
      ],
    },
    userRights: {
      shortTitle: "Tus derechos y DMCA",
      title: "Tus derechos y solicitudes de retirada (DMCA)",
      intro: "Mantienes en todo momento el control sobre los datos de tu cuenta en StreamKeeper:",
      bulletInspectBilling:
        "Consultar los beneficios de tu plan activo, el uso de tu cuota de canales y los pedidos de mejora recientes directamente en la aplicación web.",
      bulletInspectNoBilling:
        "Consultar el estado de tu prueba activa y el uso de tu cuota de canales directamente en la aplicación web.",
      bulletManage:
        "Agregar, pausar o eliminar en cualquier momento los canales monitoreados y las grabaciones vinculadas a tu cuenta.",
      bulletDelete:
        "Descargar una copia en JSON de tus datos personales, editar tu nombre visible o retirar tu consentimiento y eliminar permanentemente tu cuenta de inmediato desde Cuenta → Privacidad y mis datos. Las solicitudes dirigidas al administrador se acusan en un plazo de 2 días hábiles.",
      bulletDmca:
        "Enviar avisos de retirada por derechos de autor (DMCA) con enlaces específicos a canales o grabaciones para su pronta revisión y eliminación.",
    },
    policyUpdates: {
      shortTitle: "Actualizaciones y contacto",
      title: "Actualizaciones de la política y contacto con el administrador",
      paragraphs: [
        "Esta Política de Privacidad puede actualizarse periódicamente a medida que se incorporen nuevas funciones o mejoras del servicio. La versión vigente actual siempre estará publicada aquí.",
        "Para consultas sobre privacidad, solicitudes de eliminación completa de cuenta o avisos de retirada por derechos de autor, comunícate directamente con el administrador de la plataforma StreamKeeper.",
      ],
    },
  },
  relatedTitleBilling: "Explorar Términos y Precios",
  relatedTitleNoBilling: "Explorar Términos de Servicio",
  relatedDescBilling:
    "Revisa las pautas de uso justo, las normas de propiedad del contenido y los planes de suscripción disponibles.",
  relatedDescNoBilling:
    "Revisa las pautas de uso justo, las cuotas de prueba y las normas de propiedad del contenido.",
};

export default esPrivacy;
