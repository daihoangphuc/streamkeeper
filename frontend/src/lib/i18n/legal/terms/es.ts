import type { TermsLegalCopy } from "../types";

const esTerms: TermsLegalCopy = {
  title: "Términos de Servicio",
  leadBilling:
    "Términos claros sobre el alcance del servicio, la responsabilidad de derechos de autor y los beneficios de cada plan en StreamKeeper.",
  leadNoBilling:
    "Términos claros sobre el alcance del servicio, la responsabilidad de derechos de autor y los límites de uso razonable en StreamKeeper.",
  highlights: {
    personal: {
      title: "Respaldos personales y de creadores",
      desc: "Archivado automático de transmisiones públicas para respaldos personales y flujos de trabajo de creadores.",
    },
    limitsBilling: {
      title: "Límites de planes claros",
      desc: "Las cuotas de canales, la duración de la prueba gratuita de 7 días y el acceso a la exportación en MP4 se ajustan claramente a cada nivel de plan.",
    },
    limitsNoBilling: {
      title: "Límites de uso claros",
      desc: "Una cuota de 2 canales y un período de prueba gratuita de 7 días mantienen la grabación automática fiable para todos los usuarios.",
    },
    copyright: {
      title: "Respeto por los derechos de autor",
      desc: "Los usuarios siguen siendo responsables de los derechos legales sobre las transmisiones archivadas.",
    },
  },
  sections: {
    scope: {
      shortTitle: "Alcance y aceptación",
      title: "Aceptación de los Términos y Alcance del Servicio",
      paragraphs: [
        "Al crear una cuenta, iniciar sesión o utilizar cualquier función de StreamKeeper, usted acepta quedar vinculado por estos Términos de Servicio.",
        "StreamKeeper proporciona herramientas automatizadas de monitoreo de transmisiones, grabación, reproducción en streaming en línea y descarga en MP4 para transmisiones en directo de acceso público, con el fin de respaldar copias personales y flujos de archivado de creadores.",
        "Disponibilidad territorial: StreamKeeper se opera desde infraestructura en Francia (Unión Europea) estrictamente para usuarios internacionales fuera de Vietnam. El servicio no se ofrece ni está destinado a usuarios ubicados en Vietnam, ni está disponible para ellos; el acceso desde Vietnam está técnicamente restringido, y el uso de VPN, servidores proxy u otros métodos para eludir las restricciones geográficas constituye una infracción de estos Términos.",
      ],
    },
    accountSecurity: {
      shortTitle: "Seguridad de la cuenta",
      title: "Responsabilidades de Cuenta y Seguridad",
      intro: "Usted es responsable de toda la actividad que ocurra en su cuenta:",
      bullets: [
        "No comparta enlaces privados de reproducción de video ni sesiones activas con terceros no autorizados.",
        "No automatice la creación masiva de cuentas para eludir los límites de la prueba gratuita de 7 días ni para abusar de la capacidad compartida de grabación.",
        "Notifique de inmediato a un administrador si sospecha de un acceso no autorizado a su cuenta.",
      ],
    },
    userResponsibility: {
      shortTitle: "Derechos de autor y DMCA",
      title: "Responsabilidad sobre el Contenido y Derechos de Autor (DMCA)",
      paragraphs: [
        "Usted es el único responsable de los canales que sigue y del uso que haga de las grabaciones archivadas. StreamKeeper actúa estrictamente como una herramienta de archivado automático operada según la selección del usuario.",
        "No debe utilizar el servicio para copiar, redistribuir ni monetizar contenido infringiendo las leyes de derechos de autor, las normas de las plataformas o la normativa aplicable.",
        "Al recibir una notificación válida de retirada conforme a la DMCA, los administradores podrán desactivar el monitoreo del canal y eliminar las grabaciones afectadas sin previo aviso.",
      ],
    },
    plansBilling: {
      shortTitleBilling: "Planes y facturación",
      shortTitleNoBilling: "Cuotas y acceso",
      titleBilling: "Planes, Cuotas y Facturación",
      titleNoBilling: "Cuotas de Uso y Período de Prueba",
      introBilling:
        "Los límites de suscripción y los precios se publican de forma transparente en nuestra página de Precios:",
      introNoBilling:
        "Para mantener estable la grabación automática de transmisiones en directo en infraestructura compartida, cada cuenta sigue límites de uso claros:",
      bulletsBilling: [
        "Prueba gratuita de 7 días ($0 / 7 días): hasta 2 canales monitoreados durante los primeros 7 días con reproducción en línea en el navegador; descarga en MP4 no incluida.",
        "Pro ($5.99/mes): hasta 10 canales monitoreados, descargas ilimitadas en MP4 y grabación prioritaria en calidad original 1080p60.",
        "Studio ($14.99/mes): hasta 35 canales monitoreados (límite de estabilidad), además de todas las funciones de Pro, cola prioritaria de exportación y soporte prioritario.",
        "Pago global: los pagos en USD y las facturas fiscales son procesados de forma segura por Polar.sh (Merchant of Record). Los beneficios del plan se activan automáticamente tras verificarse la confirmación del pago.",
        "Vencimiento y renovación: cuando vence o se revoca una prueba de 7 días o un plan de pago, la grabación automática de canales se pausa automáticamente mientras las grabaciones existentes siguen disponibles para verse en línea dentro del período de retención. Renueve o mejore su plan en cualquier momento para reanudar.",
      ],
      bulletsNoBilling: [
        "Acceso gratuito de 7 días: las cuentas nuevas pueden monitorear hasta 2 canales automáticamente, ver grabaciones en línea en el navegador y exportar archivos MP4 durante la ventana inicial de 7 días.",
        "Después de 7 días: el monitoreo automático de canales y las nuevas exportaciones en MP4 se pausan automáticamente para conservar la capacidad del servidor, mientras las grabaciones existentes siguen disponibles para verse en línea dentro del período de retención.",
        "Actualizaciones futuras: cualquier nivel adicional o cuota ampliada que se introduzca posteriormente se comunicará con claridad antes de entrar en vigor.",
      ],
    },
    fairUse: {
      shortTitle: "Uso razonable y límites",
      title: "Uso Razonable y Protección del Servicio",
      intro:
        "Para mantener la grabación fiable para todos los usuarios, StreamKeeper aplica medidas de uso razonable:",
      bullets: [
        "Límites razonables de solicitudes y un máximo de 5 órdenes pendientes simultáneas no vencidas por usuario.",
        "Prohibición de ataques de denegación de servicio, escaneo de vulnerabilidades, abuso de exportaciones o falsificación de confirmaciones de pago.",
        "Las tareas de exportación en MP4 pueden colocarse en una cola equitativa durante períodos de carga pico.",
      ],
      bulletsNoBilling: [
        "Límites razonables de frecuencia de solicitudes para mantener la grabación automática fiable para todos los usuarios.",
        "Prohibición de ataques de denegación de servicio, escaneo de vulnerabilidades o abuso de exportaciones automatizadas.",
        "Las tareas de exportación en MP4 pueden colocarse en una cola equitativa durante períodos de carga pico.",
      ],
    },
    availability: {
      shortTitle: "Disponibilidad y exención",
      title: "Disponibilidad del Servicio y Exención de Responsabilidad",
      paragraphs: [
        'El servicio se proporciona "tal cual" ("as-is"). Aunque operamos servidores de grabación redundantes y reintentos automáticos para maximizar la fiabilidad, no se puede garantizar una grabación ininterrumpida si las plataformas de transmisión de origen cambian sus protocolos o sufren interrupciones.',
        "En la máxima medida permitida por la ley, StreamKeeper no será responsable por daños indirectos derivados de segmentos de transmisión perdidos o de limpiezas programadas de retención.",
      ],
    },
    enforcement: {
      shortTitle: "Cumplimiento y cambios",
      title: "Cumplimiento y Actualizaciones de Estos Términos",
      paragraphs: [
        "Los administradores se reservan el derecho de suspender, restringir o cancelar cuentas que incumplan sustancialmente estos términos, falsifiquen transacciones de facturación o amenacen la estabilidad de la plataforma.",
        "Estos Términos de Servicio pueden revisarse periódicamente para reflejar nuevas funciones o reglas operativas. El uso continuo de StreamKeeper implica la aceptación de la versión más reciente publicada.",
      ],
      paragraphsNoBilling: [
        "Los administradores se reservan el derecho de suspender, restringir o cancelar cuentas que incumplan sustancialmente estos términos, abusen de la capacidad compartida de grabación o amenacen la estabilidad de la plataforma.",
        "Estos Términos de Servicio pueden revisarse periódicamente para reflejar nuevas funciones o reglas operativas. Cuando se produzcan cambios sustanciales en el tratamiento de datos, solicitaremos un nuevo consentimiento explícito.",
      ],
    },
  },
  relatedTitleBilling: "Privacidad y planes",
  relatedTitleNoBilling: "Conozca más sobre su privacidad",
  relatedDescBilling:
    "Descubra cómo StreamKeeper protege su sesión y compare nuestros planes Prueba gratuita de 7 días, Pro y Studio.",
  relatedDescNoBilling:
    "Descubra cómo StreamKeeper protege su sesión de inicio de sesión y mantiene aislados los datos de cada cuenta.",
};

export default esTerms;
