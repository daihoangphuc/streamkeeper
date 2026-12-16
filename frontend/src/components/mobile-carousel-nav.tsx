import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import {
  Activity,
  BookOpen,
  Compass,
  CreditCard,
  DollarSign,
  FileText,
  Film,
  Gauge,
  HelpCircle,
  Home,
  LogIn,
  PlayCircle,
  Radio,
  Server,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Users,
  Webhook,
  type LucideIcon,
} from "lucide-react";
import {
  startTransition,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { stripTrailingSlashes } from "@/lib/api-client";
import { useLang, useT } from "@/lib/i18n";
import { getLocalizedLandingPath, resolveSeoLandingPath } from "@/lib/seo-locales";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { cn } from "@/lib/utils";

export type MobileCarouselRole = "public" | "user" | "admin";

interface CarouselNavItem {
  id: string;
  to: string;
  hash?: string;
  label: string;
  shortLabel?: string;
  icon: LucideIcon;
  matchPrefix?: boolean;
  isHome?: boolean;
}

function itemMatchesLocation(item: CarouselNavItem, pathname: string, cleanHash: string): boolean {
  if (item.hash) {
    return resolveSeoLandingPath(pathname) !== null && cleanHash === item.hash;
  }
  if (item.isHome) {
    return resolveSeoLandingPath(pathname) !== null && !cleanHash;
  }
  if (item.matchPrefix) {
    return pathname === item.to || pathname.startsWith(`${item.to}/`);
  }
  return pathname === item.to;
}

const ITEM_WIDTH = 70;
const PILL_HEIGHT = 68;
const DOME_HEIGHT = 16;
const TOTAL_BG_HEIGHT = PILL_HEIGHT + DOME_HEIGHT; // 84px
const PILL_RADIUS = PILL_HEIGHT / 2; // 34px

// Critically-damped spring constants (snappy ~180ms settle, silky 120fps glide, zero bounce)
const SPRING_STIFFNESS = 380;
const SPRING_DAMPING = 39;

// Frame-rate-independent drag smoothing rate (eliminates 1px OS pointer polling steppiness
// while staying glued under the finger with ~7ms lag)
const DRAG_FOLLOW_RATE = 54;

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/**
 * Generates ONE continuous closed SVG path combining the rounded floating pill
 * and the smooth center curved dome — zero horizontal border seams in Dark & Light modes.
 */
function buildSeamlessPillPath(width: number): string {
  const w = Math.max(220, Math.round(width));
  const r = PILL_RADIUS;
  const topY = DOME_HEIGHT + 0.5;
  const botY = TOTAL_BG_HEIGHT - 0.5;
  const peakY = 1.0;
  const cx = w / 2;
  const domeHalf = Math.min(68, Math.max(46, (w - r * 2 - 12) / 2));
  const dl = cx - domeHalf;
  const dr = cx + domeHalf;

  return [
    `M ${r} ${botY}`,
    `A ${r - 0.5} ${r - 0.5} 0 0 1 ${r} ${topY}`,
    `L ${dl.toFixed(1)} ${topY}`,
    `C ${(dl + domeHalf * 0.44).toFixed(1)} ${topY} ${(cx - domeHalf * 0.46).toFixed(1)} ${peakY} ${cx.toFixed(1)} ${peakY}`,
    `C ${(cx + domeHalf * 0.46).toFixed(1)} ${peakY} ${(dr - domeHalf * 0.44).toFixed(1)} ${topY} ${dr.toFixed(1)} ${topY}`,
    `L ${w - r} ${topY}`,
    `A ${r - 0.5} ${r - 0.5} 0 0 1 ${w - r} ${botY}`,
    "Z",
  ].join(" ");
}

/**
 * High-FPS Center-Focus Spring Carousel Bottom Navigation Bar for Mobile Web (`< 768px`).
 *
 * Engineered for locked 60–144fps press-hold-drag and jank-free page transitions:
 * - Mounted persistently at the app root so it NEVER unmounts/flashes across route changes
 * - Native DOM pointer listeners + single unified rAF physics loop (drag smoothing -> spring)
 * - 100% GPU compositor-only updates (`translate3d`, `scale3d`, `opacity`) — ZERO DOM
 *   attribute flips, ZERO font-weight reflows, ZERO `mask-image` offscreen copies, ZERO layout reads
 * - Proactive `router.preloadRoute()` while dragging across items so target route chunks are
 *   already warm in memory before finger release
 * - Navigation commits via `startTransition` right after the spring locks in cleanly
 */
export function MobileCarouselNav({
  role,
  className,
}: {
  role: MobileCarouselRole;
  className?: string;
}) {
  const tr = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const router = useRouter();
  const uid = useId().replace(/:/g, "");
  const fillId = `sk-nav-fill-${uid}`;
  const haloId = `sk-nav-halo-${uid}`;
  const clipId = `sk-nav-clip-${uid}`;
  const { billingVisible } = useBillingVisibility();
  const homePath = getLocalizedLandingPath(lang);
  const rawPathname = useRouterState({ select: (s) => s.location.pathname });
  const rawHash = useRouterState({ select: (s) => s.location.hash });
  const pathname = stripTrailingSlashes(rawPathname) || "/";

  const items = useMemo<readonly CarouselNavItem[]>(() => {
    if (role === "admin") {
      // 1:1 parity with desktop AppSidebar NAV_DEFINITIONS (plus Home right before Overview
      // so admins visiting "/" see Home active and can glide straight into Overview & all 12 sections).
      return [
        { id: "home", to: homePath, label: tr("nav.home"), icon: Home, isHome: true },
        {
          id: "dashboard",
          to: "/dashboard",
          label: tr("nav.overview"),
          icon: Activity,
          matchPrefix: false,
        },
        {
          id: "revenue",
          to: "/revenue",
          label: tr("nav.revenue"),
          icon: DollarSign,
          matchPrefix: true,
        },
        {
          id: "discovery",
          to: "/discovery",
          label: tr("nav.discovery"),
          icon: Compass,
          matchPrefix: true,
        },
        { id: "targets", to: "/targets", label: tr("nav.targets"), icon: Radio, matchPrefix: true },
        {
          id: "recordings",
          to: "/recordings",
          label: tr("nav.recordings"),
          icon: Film,
          matchPrefix: true,
        },
        { id: "nodes", to: "/nodes", label: tr("nav.nodes"), icon: Server, matchPrefix: true },
        {
          id: "proxies",
          to: "/proxies",
          label: tr("nav.proxies"),
          shortLabel: "Proxies",
          icon: ShieldCheck,
          matchPrefix: true,
        },
        {
          id: "webhooks",
          to: "/webhooks",
          label: tr("nav.webhooks"),
          icon: Webhook,
          matchPrefix: true,
        },
        { id: "users", to: "/users", label: tr("nav.users"), icon: Users, matchPrefix: true },
        { id: "guide", to: "/guide", label: tr("nav.guide"), icon: BookOpen, matchPrefix: true },
        { id: "system", to: "/system", label: tr("nav.system"), icon: Gauge, matchPrefix: true },
        {
          id: "settings",
          to: "/settings",
          label: tr("nav.settings"),
          icon: Settings,
          matchPrefix: true,
        },
      ];
    }

    if (role === "user") {
      // Authenticated regular user: landing sections + Privacy/Terms on the left of Home,
      // and 1:1 desktop workspace links (Discovery, Channels, Recordings, Pricing) on the right.
      return [
        { id: "faq", to: homePath, hash: "faq", label: tr("nav.faq"), icon: HelpCircle },
        { id: "demo", to: homePath, hash: "demo-video", label: tr("nav.demo"), icon: PlayCircle },
        { id: "terms", to: "/terms", label: tr("nav.terms"), icon: FileText },
        { id: "privacy", to: "/privacy", label: tr("nav.privacy"), icon: Shield },
        {
          id: "features",
          to: homePath,
          hash: "how-it-works",
          label: tr("nav.features"),
          icon: Sparkles,
        },
        { id: "home", to: homePath, label: tr("nav.home"), icon: Home, isHome: true },
        {
          id: "discovery",
          to: "/discovery",
          label: tr("nav.discovery"),
          icon: Compass,
          matchPrefix: true,
        },
        {
          id: "targets",
          to: "/targets",
          label: tr("nav.channels"),
          icon: Radio,
          matchPrefix: true,
        },
        {
          id: "recordings",
          to: "/recordings",
          label: tr("nav.recordings"),
          icon: Film,
          matchPrefix: true,
        },
        ...(billingVisible
          ? [{ id: "pricing", to: "/pricing", label: tr("nav.pricing"), icon: CreditCard }]
          : []),
      ];
    }

    // Guest / public: Home, Privacy, Terms, homepage sections (Features, Demo, FAQ), Pricing & Sign in.
    return [
      { id: "faq", to: homePath, hash: "faq", label: tr("nav.faq"), icon: HelpCircle },
      { id: "terms", to: "/terms", label: tr("nav.terms"), icon: FileText },
      { id: "privacy", to: "/privacy", label: tr("nav.privacy"), icon: Shield },
      {
        id: "features",
        to: homePath,
        hash: "how-it-works",
        label: tr("nav.features"),
        icon: Sparkles,
      },
      { id: "home", to: homePath, label: tr("nav.home"), icon: Home, isHome: true },
      ...(billingVisible
        ? [{ id: "pricing", to: "/pricing", label: tr("nav.pricing"), icon: CreditCard }]
        : []),
      { id: "demo", to: homePath, hash: "demo-video", label: tr("nav.demo"), icon: PlayCircle },
      { id: "login", to: "/login", label: tr("nav.signIn"), icon: LogIn },
    ];
  }, [role, tr, homePath, billingVisible]);

  const cleanHash = rawHash.replace(/^#/, "");

  const activeRouteIndex = useMemo(() => {
    if (cleanHash && resolveSeoLandingPath(pathname) !== null) {
      const hashIdx = items.findIndex((item) => item.hash === cleanHash);
      if (hashIdx >= 0) return hashIdx;
    }

    const idx = items.findIndex((item) => {
      if (item.hash) return false;
      if (item.isHome) return resolveSeoLandingPath(pathname) !== null;
      if (item.matchPrefix) {
        return pathname === item.to || pathname.startsWith(`${item.to}/`);
      }
      return pathname === item.to;
    });

    if (idx >= 0) return idx;
    const defaultIdx = items.findIndex(
      (item) => item.id === (role === "admin" ? "dashboard" : "home"),
    );
    return defaultIdx >= 0 ? defaultIdx : Math.floor(items.length / 2);
  }, [items, pathname, cleanHash, role]);

  const pillRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const orbWrapRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const orbBgRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const iconMutedRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const iconActiveRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const labelRefs = useRef<Array<HTMLSpanElement | null>>([]);

  const [pillWidth, setPillWidth] = useState(366);
  const [selectedIndex, setSelectedIndex] = useState(activeRouteIndex);

  // Pure mutable physics & compositor state — zero React re-renders during drag or spring motion!
  const itemsRef = useRef(items);
  const pillWidthRef = useRef(pillWidth);
  const activeRouteIndexRef = useRef(activeRouteIndex);
  const pathnameRef = useRef(pathname);
  const cleanHashRef = useRef(cleanHash);
  const prevRoleRef = useRef<MobileCarouselRole>(role);
  const offsetRef = useRef(activeRouteIndex * ITEM_WIDTH);
  const dragTargetOffsetRef = useRef(activeRouteIndex * ITEM_WIDTH);
  const targetOffsetRef = useRef(activeRouteIndex * ITEM_WIDTH);
  const velocityRef = useRef(0); // px/sec
  const modeRef = useRef<"idle" | "drag" | "spring">("idle");
  const loopRafRef = useRef<number | null>(null);
  const navCommitRafRef = useRef<number | null>(null);
  const pendingNavResetTimerRef = useRef<number | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const lastFrameTsRef = useRef(0);
  const pendingNavIndexRef = useRef<number | null>(null);
  const lastPreloadedIdxRef = useRef<number>(-1);
  const preloadedRoutesRef = useRef<Set<string>>(new Set());
  const lastPointerTapTsRef = useRef(0);
  const didMountRef = useRef(false);

  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    pointerType: string;
    rawStartX: number;
    startX: number;
    startOffset: number;
    downTime: number;
    moved: boolean;
    captured: boolean;
    downIndex: number | null;
    samples: Array<{ x: number; t: number }>;
  }>({
    active: false,
    pointerId: -1,
    pointerType: "touch",
    rawStartX: 0,
    startX: 0,
    startOffset: 0,
    downTime: 0,
    moved: false,
    captured: false,
    downIndex: null,
    samples: [],
  });

  itemsRef.current = items;
  activeRouteIndexRef.current = activeRouteIndex;
  pathnameRef.current = pathname;
  cleanHashRef.current = cleanHash;

  const preloadRouteForIndex = useCallback(
    (idx: number) => {
      const list = itemsRef.current;
      if (idx < 0 || idx >= list.length) return;
      if (lastPreloadedIdxRef.current === idx) return;
      lastPreloadedIdxRef.current = idx;
      const item = list[idx];
      if (!item || item.to === pathnameRef.current) return;
      if (preloadedRoutesRef.current.has(item.to)) return;
      preloadedRoutesRef.current.add(item.to);
      void router.preloadRoute({ to: item.to as "/" }).catch(() => {
        preloadedRoutesRef.current.delete(item.to);
      });
    },
    [router],
  );

  /**
   * Pure GPU compositor paint: writes ONLY `transform` (`translate3d` / `scale3d`) and `opacity`.
   * Zero DOM attribute mutations, zero font-weight reflows, zero layout reads.
   */
  const paintFrame = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;

    const offset = offsetRef.current;
    const count = itemsRef.current.length;
    const pillHalf = pillWidthRef.current * 0.5;
    // Keep ±2 peeking slots (e.g. Channels / Privacy) crisp and clearly tappable on 360–390px
    // screens, while softly fading slots beyond ±2 into the rounded pill corners.
    const edgeStart = Math.max(ITEM_WIDTH * 1.9, pillHalf - 22);
    const edgeEnd = Math.max(edgeStart + 28, pillHalf + 26);
    const edgeSpan = Math.max(1, edgeEnd - edgeStart);

    const railX = -ITEM_WIDTH * 0.5 - offset;
    rail.style.transform = `translate3d(${railX.toFixed(2)}px, 0, 0)`;

    for (let i = 0; i < count; i++) {
      const orbWrap = orbWrapRefs.current[i];
      const orbBg = orbBgRefs.current[i];
      const iconMuted = iconMutedRefs.current[i];
      const iconActive = iconActiveRefs.current[i];
      const label = labelRefs.current[i];
      if (!orbWrap || !orbBg || !iconMuted || !iconActive || !label) continue;

      const absPx = Math.abs(i * ITEM_WIDTH - offset);
      const dist = absPx / ITEM_WIDTH;
      const edgeFade = 1 - smoothstep((absPx - edgeStart) / edgeSpan);

      let scale: number;
      let lift: number;
      let itemOpacity: number;
      let orbOpacity: number;
      let labelShift: number;
      let labelScale: number;
      let labelOpacity: number;

      if (dist <= 1) {
        const s = smoothstep(dist);
        scale = 1.18 - 0.26 * s; // 1.18 -> 0.92
        lift = -15 * (1 - s); // -15px -> 0px
        itemOpacity = (1 - 0.14 * s) * edgeFade;
        orbOpacity = smoothstep(1 - dist / 0.65);
        labelShift = -2.5 * (1 - s);
        labelScale = 1.04 - 0.08 * s; // 1.04 -> 0.96
        labelOpacity = (1 - 0.34 * s) * edgeFade; // 1.0 -> 0.66
      } else {
        const u = Math.min(1, dist - 1);
        scale = 0.92 - 0.14 * u; // 0.92 -> 0.78
        lift = 0;
        itemOpacity = (0.86 - 0.36 * u) * edgeFade;
        orbOpacity = 0;
        labelShift = 0;
        labelScale = 0.96 - 0.06 * u;
        labelOpacity = (0.66 - 0.28 * u) * edgeFade;
      }

      orbWrap.style.transform = `translate3d(0, ${lift.toFixed(2)}px, 0) scale3d(${scale.toFixed(3)}, ${scale.toFixed(3)}, 1)`;
      orbWrap.style.opacity = itemOpacity.toFixed(3);
      orbBg.style.opacity = orbOpacity.toFixed(3);
      iconActive.style.opacity = orbOpacity.toFixed(3);
      iconMuted.style.opacity = (1 - orbOpacity).toFixed(3);
      label.style.transform = `translate3d(0, ${labelShift.toFixed(2)}px, 0) scale3d(${labelScale.toFixed(3)}, ${labelScale.toFixed(3)}, 1)`;
      label.style.opacity = labelOpacity.toFixed(3);
    }
  }, []);

  const stopLoop = useCallback(() => {
    modeRef.current = "idle";
    if (loopRafRef.current !== null) {
      window.cancelAnimationFrame(loopRafRef.current);
      loopRafRef.current = null;
    }
  }, []);

  const cancelPendingNavCommit = useCallback(() => {
    if (navCommitRafRef.current !== null) {
      window.cancelAnimationFrame(navCommitRafRef.current);
      navCommitRafRef.current = null;
    }
    if (pendingNavResetTimerRef.current !== null) {
      window.clearTimeout(pendingNavResetTimerRef.current);
      pendingNavResetTimerRef.current = null;
    }
  }, []);

  const navigateToItem = useCallback(
    (item: CarouselNavItem) => {
      const curPath = pathnameRef.current;
      if (item.hash) {
        const onLanding = resolveSeoLandingPath(curPath) !== null;
        if (onLanding) {
          const targetEl = document.getElementById(item.hash);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
          }
          if (cleanHashRef.current !== item.hash) {
            startTransition(() => {
              void navigate({
                to: curPath as "/",
                hash: item.hash,
                replace: true,
                resetScroll: false,
              });
            });
          }
          return;
        }
        startTransition(() => {
          void navigate({ to: item.to as "/", hash: item.hash });
        });
        return;
      }

      if (item.isHome && resolveSeoLandingPath(curPath) !== null) {
        window.scrollTo({ top: 0, behavior: "smooth" });
        if (cleanHashRef.current || window.location.hash) {
          startTransition(() => {
            void navigate({
              to: curPath as "/",
              hash: undefined,
              replace: true,
              resetScroll: false,
            });
          });
        }
        return;
      }

      if (curPath === item.to) return;
      startTransition(() => {
        void navigate({ to: item.to as "/" });
      });
    },
    [navigate],
  );

  const commitNavigationAfterPaint = useCallback(
    (commitIdx: number) => {
      cancelPendingNavCommit();
      // Keep pendingNavIndexRef locked across the paint frame and concurrent lazy route transition
      // so an unrelated re-render never yanks the orb back or cancels the pending navigation.
      pendingNavIndexRef.current = commitIdx;
      // Wait 1 paint frame after the spring locks to dead center so the final orb frame
      // lands at locked 120fps before React begins concurrent transition work for the new route.
      navCommitRafRef.current = window.requestAnimationFrame(() => {
        navCommitRafRef.current = null;
        const item = itemsRef.current[commitIdx];
        setSelectedIndex(commitIdx);
        const needsNavigation =
          Boolean(item) &&
          (!itemMatchesLocation(item!, pathnameRef.current, cleanHashRef.current) ||
            Boolean(item!.hash) ||
            Boolean(item!.isHome));
        if (item && needsNavigation) {
          navigateToItem(item);
          // Safety fallback: clear pending lock if a route guard blocks/redirects elsewhere.
          pendingNavResetTimerRef.current = window.setTimeout(() => {
            pendingNavResetTimerRef.current = null;
            if (pendingNavIndexRef.current === commitIdx) {
              pendingNavIndexRef.current = null;
            }
          }, 1500);
        } else {
          pendingNavIndexRef.current = null;
        }
      });
    },
    [cancelPendingNavCommit, navigateToItem],
  );

  const ensureLoopRunning = useCallback(() => {
    if (loopRafRef.current !== null) return;
    lastFrameTsRef.current = performance.now();

    const tick = (now: number) => {
      const dt = Math.min(0.032, Math.max(0.002, (now - lastFrameTsRef.current) / 1000));
      lastFrameTsRef.current = now;

      const mode = modeRef.current;
      if (mode === "drag") {
        const alpha = 1 - Math.exp(-DRAG_FOLLOW_RATE * dt);
        const diff = dragTargetOffsetRef.current - offsetRef.current;
        if (Math.abs(diff) > 0.05) {
          offsetRef.current += diff * alpha;
        } else {
          offsetRef.current = dragTargetOffsetRef.current;
        }
        paintFrame();
        const nearest = Math.max(
          0,
          Math.min(itemsRef.current.length - 1, Math.round(offsetRef.current / ITEM_WIDTH)),
        );
        preloadRouteForIndex(nearest);
        loopRafRef.current = window.requestAnimationFrame(tick);
        return;
      }

      if (mode === "spring") {
        const displacement = offsetRef.current - targetOffsetRef.current;
        const accel = -SPRING_STIFFNESS * displacement - SPRING_DAMPING * velocityRef.current;
        velocityRef.current += accel * dt;
        offsetRef.current += velocityRef.current * dt;

        if (
          Math.abs(offsetRef.current - targetOffsetRef.current) < 1.0 &&
          Math.abs(velocityRef.current) < 20
        ) {
          offsetRef.current = targetOffsetRef.current;
          velocityRef.current = 0;
          modeRef.current = "idle";
          loopRafRef.current = null;
          paintFrame();

          const settledIdx = Math.round(targetOffsetRef.current / ITEM_WIDTH);
          const commitIdx = pendingNavIndexRef.current;
          if (commitIdx !== null) {
            commitNavigationAfterPaint(commitIdx);
          } else {
            setSelectedIndex(settledIdx);
          }
          return;
        }

        paintFrame();
        loopRafRef.current = window.requestAnimationFrame(tick);
        return;
      }

      loopRafRef.current = null;
    };

    loopRafRef.current = window.requestAnimationFrame(tick);
  }, [commitNavigationAfterPaint, paintFrame, preloadRouteForIndex]);

  /** Smooth critically-damped spring glide to target item index. */
  const animateToIndex = useCallback(
    (
      targetIdx: number,
      options?: { initialVelocity?: number; commitNav?: boolean; instant?: boolean },
    ) => {
      const count = itemsRef.current.length;
      if (count === 0) return;

      const clampedIdx = Math.max(0, Math.min(count - 1, targetIdx));
      const targetOffset = clampedIdx * ITEM_WIDTH;
      targetOffsetRef.current = targetOffset;

      if (options?.commitNav) {
        preloadRouteForIndex(clampedIdx);
      }

      const prefersReduced =
        typeof window !== "undefined" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;

      // Already settled right on target — skip redundant animation restart so there is ZERO jerk!
      if (
        options?.instant ||
        prefersReduced ||
        (Math.abs(offsetRef.current - targetOffset) < 0.5 &&
          Math.abs(options?.initialVelocity ?? velocityRef.current) < 6)
      ) {
        stopLoop();
        offsetRef.current = targetOffset;
        dragTargetOffsetRef.current = targetOffset;
        velocityRef.current = 0;
        pendingNavIndexRef.current = null;
        paintFrame();
        if (options?.commitNav) {
          commitNavigationAfterPaint(clampedIdx);
        } else {
          setSelectedIndex(clampedIdx);
        }
        return;
      }

      cancelPendingNavCommit();
      velocityRef.current = options?.initialVelocity ?? velocityRef.current;
      pendingNavIndexRef.current = options?.commitNav ? clampedIdx : null;
      modeRef.current = "spring";
      ensureLoopRunning();
    },
    [
      cancelPendingNavCommit,
      commitNavigationAfterPaint,
      ensureLoopRunning,
      paintFrame,
      preloadRouteForIndex,
      stopLoop,
    ],
  );

  // Measure pill width responsively so the single-path SVG pill + curved dome is pixel-exact
  useEffect(() => {
    const el = pillRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0 && next !== pillWidthRef.current) {
        pillWidthRef.current = next;
        setPillWidth(next);
        paintFrame();
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure, { passive: true });
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [paintFrame]);

  // Paint initial frame synchronously before browser paint and sync external route or role changes
  useLayoutEffect(() => {
    itemRefs.current.length = items.length;
    orbWrapRefs.current.length = items.length;
    orbBgRefs.current.length = items.length;
    iconMutedRefs.current.length = items.length;
    iconActiveRefs.current.length = items.length;
    labelRefs.current.length = items.length;

    const roleChanged = prevRoleRef.current !== role;
    prevRoleRef.current = role;

    if (dragRef.current.active && !roleChanged) return;
    // Once the router commits the pending target route, clear the in-flight navigation lock.
    if (!roleChanged && pendingNavIndexRef.current === activeRouteIndex) {
      pendingNavIndexRef.current = null;
      if (pendingNavResetTimerRef.current !== null) {
        window.clearTimeout(pendingNavResetTimerRef.current);
        pendingNavResetTimerRef.current = null;
      }
    }
    // Do not yank the orb back to the previous route while a user-initiated tap/drag
    // navigation is actively gliding or committing to its destination.
    if (
      !roleChanged &&
      pendingNavIndexRef.current !== null &&
      pendingNavIndexRef.current !== activeRouteIndex
    ) {
      paintFrame();
      return;
    }
    const targetOffset = activeRouteIndex * ITEM_WIDTH;
    if (!didMountRef.current || roleChanged) {
      didMountRef.current = true;
      stopLoop();
      cancelPendingNavCommit();
      lastPreloadedIdxRef.current = -1;
      offsetRef.current = targetOffset;
      dragTargetOffsetRef.current = targetOffset;
      targetOffsetRef.current = targetOffset;
      velocityRef.current = 0;
      paintFrame();
      setSelectedIndex(activeRouteIndex);
      return;
    }
    // If our drag/spring already landed on this exact route, just ensure selectedIndex matches
    // without touching the already-settled GPU transform!
    if (modeRef.current === "idle" && Math.abs(offsetRef.current - targetOffset) < 0.5) {
      paintFrame();
      setSelectedIndex(activeRouteIndex);
      return;
    }
    animateToIndex(activeRouteIndex, { instant: false, commitNav: false });
  }, [
    activeRouteIndex,
    items.length,
    role,
    animateToIndex,
    cancelPendingNavCommit,
    paintFrame,
    stopLoop,
  ]);

  // Attach NATIVE DOM pointer listeners to bypass React SyntheticEvent overhead on 120–240Hz inputs
  useEffect(() => {
    const pill = pillRef.current;
    if (!pill) return;

    const resolveIndexFromEvent = (event: PointerEvent): number | null => {
      const targetEl = (event.target as Element | null)?.closest("[data-carousel-index]");
      const rawIdx = targetEl?.getAttribute("data-carousel-index");
      const parsedIdx = rawIdx !== null && rawIdx !== undefined ? Number(rawIdx) : Number.NaN;
      if (Number.isInteger(parsedIdx)) return parsedIdx;

      const count = itemsRef.current.length;
      if (count === 0) return null;
      const rect = pill.getBoundingClientRect();
      const relX = event.clientX - (rect.left + rect.width * 0.5);
      const estimated = Math.round((offsetRef.current + relX) / ITEM_WIDTH);
      if (estimated >= 0 && estimated < count) return estimated;
      return null;
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;

      cancelPendingNavCommit();
      pendingNavIndexRef.current = null;
      if (wheelTimerRef.current !== null) {
        window.clearTimeout(wheelTimerRef.current);
        wheelTimerRef.current = null;
      }

      const downIndex = resolveIndexFromEvent(event);

      // Immediately start preloading tapped item even before pointerup
      if (downIndex !== null) {
        preloadRouteForIndex(downIndex);
      }

      const now = performance.now();
      dragTargetOffsetRef.current = offsetRef.current;
      dragRef.current = {
        active: true,
        pointerId: event.pointerId,
        pointerType: event.pointerType || "touch",
        rawStartX: event.clientX,
        startX: event.clientX,
        startOffset: offsetRef.current,
        downTime: now,
        moved: false,
        captured: false,
        downIndex,
        samples: [{ x: event.clientX, t: now }],
      };
      // Wait to capture pointer / enter drag loop until movement crosses tapSlop so
      // normal mobile taps on edge buttons (e.g. Channels) are NEVER swallowed as micro-drags.
    };

    const handlePointerMove = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag.active || event.pointerId !== drag.pointerId) return;

      const tapSlop = drag.pointerType === "touch" ? 14 : 6;
      const rawDx = event.clientX - drag.rawStartX;
      if (!drag.moved) {
        if (Math.abs(rawDx) <= tapSlop) return;
        drag.moved = true;
        drag.startX = event.clientX;
        drag.startOffset = offsetRef.current;
        velocityRef.current = 0;
        modeRef.current = "drag";
        pill.dataset.dragging = "true";
        try {
          pill.setPointerCapture?.(event.pointerId);
          drag.captured = true;
        } catch {
          drag.captured = false;
        }
        ensureLoopRunning();
      }

      const dx = event.clientX - drag.startX;
      const maxOffset = Math.max(0, (itemsRef.current.length - 1) * ITEM_WIDTH);
      let nextOffset = drag.startOffset - dx;
      // Elastic rubber-band resistance beyond the first and last items
      if (nextOffset < 0) {
        nextOffset = nextOffset * 0.28;
      } else if (nextOffset > maxOffset) {
        nextOffset = maxOffset + (nextOffset - maxOffset) * 0.28;
      }

      dragTargetOffsetRef.current = nextOffset;

      const now = performance.now();
      drag.samples.push({ x: event.clientX, t: now });
      while (drag.samples.length > 2 && now - drag.samples[0]!.t > 75) {
        drag.samples.shift();
      }
    };

    const finishPointerDrag = (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag.active || event.pointerId !== drag.pointerId) return;

      const isCancel = event.type === "pointercancel";
      const wasMoved = drag.moved;
      const wasCaptured = drag.captured;
      const downIndex = drag.downIndex;
      const downTime = drag.downTime;
      const rawDx = event.clientX - drag.rawStartX;
      const samples = drag.samples;
      drag.active = false;
      drag.moved = false;
      drag.captured = false;
      drag.downIndex = null;
      drag.samples = [];

      pill.dataset.dragging = "false";
      if (wasCaptured) {
        try {
          if (pill.hasPointerCapture?.(event.pointerId)) {
            pill.releasePointerCapture(event.pointerId);
          }
        } catch {
          /* ignore synthetic/cancelled pointer release errors */
        }
      }

      const count = itemsRef.current.length;
      if (count === 0) {
        stopLoop();
        return;
      }

      if (isCancel && !wasMoved) {
        return;
      }

      const now = performance.now();
      const quickTapWithTinyDrift =
        !isCancel &&
        now - downTime < 260 &&
        Math.abs(rawDx) < 24 &&
        downIndex !== null &&
        downIndex >= 0 &&
        downIndex < count;

      if (!wasMoved || quickTapWithTinyDrift) {
        lastPointerTapTsRef.current = now;
        if (downIndex !== null && downIndex >= 0 && downIndex < count) {
          animateToIndex(downIndex, { initialVelocity: 0, commitNav: true });
          return;
        }
        const nearest = Math.round(offsetRef.current / ITEM_WIDTH);
        animateToIndex(nearest, { initialVelocity: 0, commitNav: true });
        return;
      }

      // Compute clean pointer velocity (px/s). If held steady > 65ms before release, drop
      // velocity to 0 so press-hold-and-place lands accurately on the centered target.
      let vxPxPerSec = 0;
      if (samples.length >= 2) {
        const oldest = samples[0]!;
        const latest = samples[samples.length - 1]!;
        const elapsedSinceLastMove = now - latest.t;
        const dtMs = latest.t - oldest.t;
        if (elapsedSinceLastMove < 65 && dtMs >= 8) {
          vxPxPerSec = ((latest.x - oldest.x) / dtMs) * 1000;
        }
      }

      const offsetVel = Math.max(-1700, Math.min(1700, -vxPxPerSec));
      const projectedOffset = dragTargetOffsetRef.current + offsetVel * 0.11;
      const targetIdx = Math.max(0, Math.min(count - 1, Math.round(projectedOffset / ITEM_WIDTH)));

      animateToIndex(targetIdx, { initialVelocity: offsetVel, commitNav: true });
    };

    pill.addEventListener("pointerdown", handlePointerDown);
    pill.addEventListener("pointermove", handlePointerMove, { passive: true });
    pill.addEventListener("pointerup", finishPointerDrag);
    pill.addEventListener("pointercancel", finishPointerDrag);

    return () => {
      pill.removeEventListener("pointerdown", handlePointerDown);
      pill.removeEventListener("pointermove", handlePointerMove);
      pill.removeEventListener("pointerup", finishPointerDrag);
      pill.removeEventListener("pointercancel", finishPointerDrag);
    };
  }, [animateToIndex, cancelPendingNavCommit, ensureLoopRunning, preloadRouteForIndex, stopLoop]);

  // Proactively warm adjacent tab chunks during browser idle so even first taps transition instantaneously
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const list = itemsRef.current;
      const cur = activeRouteIndexRef.current;
      for (const delta of [-1, 1, -2, 2]) {
        const idx = cur + delta;
        if (idx >= 0 && idx < list.length) {
          const item = list[idx];
          if (item && item.to !== pathnameRef.current && !preloadedRoutesRef.current.has(item.to)) {
            preloadedRoutesRef.current.add(item.to);
            void router.preloadRoute({ to: item.to as "/" }).catch(() => {
              preloadedRoutesRef.current.delete(item.to);
            });
          }
        }
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [activeRouteIndex, items.length, router]);

  // Cleanup timers & rAFs on unmount
  useEffect(() => {
    return () => {
      stopLoop();
      cancelPendingNavCommit();
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
    };
  }, [cancelPendingNavCommit, stopLoop]);

  // Trackpad / mouse horizontal wheel support with smooth debounced spring settle
  const onWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    const delta = Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (Math.abs(delta) < 1) return;
    cancelPendingNavCommit();
    const maxOffset = Math.max(0, (itemsRef.current.length - 1) * ITEM_WIDTH);
    dragTargetOffsetRef.current = Math.max(
      0,
      Math.min(maxOffset, dragTargetOffsetRef.current + delta * 0.65),
    );
    modeRef.current = "drag";
    ensureLoopRunning();

    if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
    wheelTimerRef.current = window.setTimeout(() => {
      wheelTimerRef.current = null;
      const nearest = Math.round(dragTargetOffsetRef.current / ITEM_WIDTH);
      animateToIndex(nearest, { initialVelocity: 0, commitNav: true });
    }, 105);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const total = items.length;
    if (total === 0) return;

    const currentIdx = Math.max(0, Math.min(total - 1, Math.round(offsetRef.current / ITEM_WIDTH)));
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIdx + 1) % total;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIdx - 1 + total) % total;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = total - 1;
    }

    if (nextIndex === null) return;
    event.preventDefault();
    itemRefs.current[nextIndex]?.focus({ preventScroll: true });
    animateToIndex(nextIndex, { initialVelocity: 0, commitNav: true });
  };

  const pillPath = useMemo(() => buildSeamlessPillPath(pillWidth), [pillWidth]);

  return (
    <nav
      dir="ltr"
      aria-label={tr("shell.mobileNav")}
      className={cn("sk-carousel-shell md:hidden", className)}
    >
      <div ref={pillRef} data-dragging="false" onWheel={onWheel} className="sk-carousel-pill">
        {/* Layer 1: Static compositor-isolated frosted blur pill (immune to DPR clip-path bugs) */}
        <div aria-hidden="true" className="sk-carousel-blur-pill" />

        {/* Layer 2: Single continuous SVG pill + curved dome fill, halo & unbroken 1px border */}
        <svg
          aria-hidden="true"
          width={pillWidth}
          height={TOTAL_BG_HEIGHT}
          viewBox={`0 0 ${pillWidth} ${TOTAL_BG_HEIGHT}`}
          fill="none"
          className="sk-carousel-svg"
        >
          <defs>
            <linearGradient id={fillId} x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--mobile-nav-fill-top)" />
              <stop offset="100%" stopColor="var(--mobile-nav-fill-bottom)" />
            </linearGradient>
            <radialGradient id={haloId} cx="50%" cy="22%" r="55%">
              <stop offset="0%" stopColor="#FC734D" stopOpacity="0.28" />
              <stop offset="60%" stopColor="#09318D" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#09318D" stopOpacity="0" />
            </radialGradient>
            <clipPath id={clipId}>
              <path d={pillPath} />
            </clipPath>
          </defs>
          <path d={pillPath} fill={`url(#${fillId})`} />
          <ellipse
            cx={pillWidth / 2}
            cy={14}
            rx={50}
            ry={22}
            fill={`url(#${haloId})`}
            clipPath={`url(#${clipId})`}
          />
          <path
            d={pillPath}
            fill="none"
            stroke="var(--mobile-nav-border)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
        </svg>

        {/* Layer 3: Pure GPU horizontal spring rail (zero mask-image surface copies, zero reflows) */}
        <div
          role="tablist"
          aria-orientation="horizontal"
          onKeyDown={handleKeyDown}
          className="sk-carousel-viewport z-10"
        >
          <div ref={railRef} className="sk-carousel-rail">
            {items.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === selectedIndex;
              const isCurrentRoute = idx === activeRouteIndex;

              return (
                <button
                  key={item.id}
                  type="button"
                  data-carousel-index={idx}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  role="tab"
                  tabIndex={isSelected ? 0 : -1}
                  title={item.label}
                  aria-label={item.label}
                  aria-selected={isSelected}
                  aria-current={isCurrentRoute ? "page" : undefined}
                  data-centered={isSelected ? "true" : "false"}
                  onClick={(event) => {
                    // Keyboard activation (event.detail === 0) OR fallback tap on mobile WebViews
                    // where click fires without a preceding pointerup handled by finishPointerDrag.
                    if (
                      event.detail === 0 ||
                      (!dragRef.current.moved &&
                        performance.now() - lastPointerTapTsRef.current > 350)
                    ) {
                      animateToIndex(idx, { initialVelocity: 0, commitNav: true });
                    }
                  }}
                  className="sk-carousel-item"
                >
                  <span
                    ref={(el) => {
                      orbWrapRefs.current[idx] = el;
                    }}
                    className="sk-carousel-orb-wrap"
                  >
                    <span
                      ref={(el) => {
                        orbBgRefs.current[idx] = el;
                      }}
                      className="sk-carousel-orb-bg"
                      aria-hidden="true"
                    />
                    <span
                      ref={(el) => {
                        iconMutedRefs.current[idx] = el;
                      }}
                      className="sk-carousel-icon-layer sk-carousel-icon-muted"
                      aria-hidden="true"
                    >
                      <Icon className="h-5 w-5" strokeWidth={1.9} />
                    </span>
                    <span
                      ref={(el) => {
                        iconActiveRefs.current[idx] = el;
                      }}
                      className="sk-carousel-icon-layer sk-carousel-icon-active"
                      aria-hidden="true"
                    >
                      <Icon className="h-5 w-5" strokeWidth={2.25} />
                    </span>
                  </span>
                  <span
                    ref={(el) => {
                      labelRefs.current[idx] = el;
                    }}
                    dir="auto"
                    className="sk-carousel-label"
                  >
                    {item.shortLabel ?? item.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </nav>
  );
}
