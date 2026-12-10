import type { LandingCopy } from "./types";

const esLanding: LandingCopy = {
  workspaceAdmin: "Abrir consola",
  workspaceUser: "Gestionar canales",
  heroEyebrow: "Archivo automático de transmisiones",
  heroTitle: "Graba cada transmisión en vivo automáticamente, sin perder un solo fotograma.",
  heroDescription:
    "Monitorea canales de TikTok Live 24/7, graba automáticamente en calidad original en cuanto los creadores salen en vivo, mira desde tu navegador y descarga archivos MP4 cuando los necesites — sin configurar servidores.",
  ctaStartTrial: "Iniciar prueba gratuita de 7 días",
  ctaViewPricing: "Ver precios",
  ctaSignIn: "Iniciar sesión",
  stat1Desc: "Calidad original nítida",
  stat2Title: "Ver y MP4",
  stat2Desc: "Mira en línea o descarga",
  stat3Desc: "Detección en vivo siempre activa",
  flowAria: "Flujo de grabación automática",
  flowTitle: "Flujo de grabación automática",
  flowStatus: "Siempre activo 24/7",
  flowMetricFreeTrial: "7 días gratis",
  pipelineStages: [
    {
      title: "Detección en vivo",
      subtitle: "Comprobación automática del estado en vivo",
      badge: "Auto",
      metric: "24/7",
    },
    {
      title: "Grabación automática",
      subtitle: "Empieza a grabar en cuanto comienza la transmisión",
      badge: "Grabar",
      metric: "1080p60",
    },
    {
      title: "Reproducción en línea",
      subtitle: "Streaming fluido en móvil y escritorio",
      badge: "Ver",
      metric: "Multidispositivo",
    },
    {
      title: "Descarga MP4",
      subtitle: "Exporta video nítido en calidad original",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "Cómo funciona",
  howSubtitle:
    "Configúralo una vez y deja que el monitoreo y archivo automáticos se encarguen de cada emisión.",
  steps: [
    {
      title: "Agrega canales para monitorear",
      desc: "Ingresa un usuario o elige creadores en Descubrir para iniciar el monitoreo automático.",
    },
    {
      title: "Detecta y graba automáticamente",
      desc: "StreamKeeper vigila el estado en vivo 24/7 y comienza a grabar en calidad original apenas el creador inicia su transmisión.",
    },
    {
      title: "Mira en línea o descarga MP4",
      desc: "Mira con fluidez en tu navegador desde escritorio o móvil, y descarga archivos MP4 con un clic en Pro.",
    },
  ],
  step3DescNoBilling:
    "Mira con fluidez en tu navegador desde escritorio o móvil, y descarga archivos MP4 con un clic.",
  capabilitiesTitle: "Diseñado para archivar transmisiones en vivo con fiabilidad",
  capabilitiesSubtitle:
    "Desde la detección en vivo hasta la reproducción fluida en el navegador y las descargas MP4, todo funciona automáticamente.",
  capabilities: [
    {
      title: "Calidad original de captura 1080p60",
      desc: "Conserva la mayor resolución de imagen y claridad de audio disponibles directamente desde la emisión.",
    },
    {
      title: "Almacenamiento automático en la nube",
      desc: "Las grabaciones se guardan y organizan automáticamente por canal — sin servidores ni configuración técnica.",
    },
    {
      title: "Espacio privado por cuenta",
      desc: "Los canales y videos guardados son estrictamente privados para tu cuenta, con inicio de sesión rápido y seguro con Google.",
    },
    {
      title: "Pensado para escritorio y móvil",
      desc: "Cada pantalla y reproductor de video se adapta con fluidez a teléfonos, tabletas y computadoras en modo claro u oscuro.",
    },
  ],
  pricingTitle: "Elige el plan ideal para tu volumen",
  pricingSubtitle:
    "Prueba gratis durante 7 días con 2 canales monitoreados y actualiza a Pro o Studio en cualquier momento para captura continua y descargas MP4.",
  pricingCompare: "Comparar todas las funciones",
  choosePlan: "Elegir {plan}",
  planPreviews: [
    {
      id: "free",
      name: "Prueba gratuita",
      period: "/ 7 días",
      summary: "Prueba de 7 días · 2 canales",
      bullets: [
        "Grabación 24/7 en calidad original durante 7 días",
        "Reproducción fluida en cualquier dispositivo, sin tarjeta",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ mes",
      summary: "10 canales + Exportación MP4 ilimitada",
      bullets: ["Descargas MP4 ilimitadas", "Calidad prioritaria de grabación 1080p60"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ mes",
      summary: "35 canales + Cola prioritaria MP4",
      bullets: [
        "Diseñado para agencias y editores",
        "Todas las funciones Pro más soporte prioritario",
      ],
    },
  ],
  freeCtaEyebrow: "Acceso gratis por 7 días · Sin tarjeta",
  freeCtaTitle: "Comienza a grabar transmisiones en vivo hoy",
  freeCtaDesc:
    "Inicia sesión con Google para monitorear 2 canales automáticamente 24/7 durante 7 días, ver con fluidez en tu navegador y descargar videos MP4 en calidad original.",
};

export default esLanding;
