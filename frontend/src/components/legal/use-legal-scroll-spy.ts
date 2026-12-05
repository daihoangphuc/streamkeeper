import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

export interface UseLegalScrollSpyOptions {
  sectionIds: readonly string[];
  outlineRef: RefObject<HTMLElement | null>;
  desktopProgressRef: RefObject<HTMLDivElement | null>;
  mobileProgressRef: RefObject<HTMLDivElement | null>;
}

export interface JumpToSectionOptions {
  updateHash?: boolean;
  behavior?: ScrollBehavior;
}

export interface UseLegalScrollSpyResult {
  activeId: string;
  showFloatingDock: boolean;
  showBackToTop: boolean;
  jumpToSection: (id: string, options?: JumpToSectionOptions) => void;
  scrollToTop: () => void;
}

interface ClickLockState {
  targetId: string;
  phase: "animating" | "settled";
  settledY: number | null;
  timerId: number | null;
}

function getCurrentScrollY(): number {
  return window.scrollY || window.pageYOffset || 0;
}

function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

export function useLegalScrollSpy({
  sectionIds,
  outlineRef,
  desktopProgressRef,
  mobileProgressRef,
}: UseLegalScrollSpyOptions): UseLegalScrollSpyResult {
  const idsKey = sectionIds.join("|");
  const sectionIdsRef = useRef<readonly string[]>(sectionIds);
  sectionIdsRef.current = sectionIds;

  const [activeId, setActiveId] = useState<string>(() => {
    const fallback = sectionIds[0] ?? "";
    if (typeof window === "undefined") return fallback;
    const hash = window.location.hash.slice(1);
    return hash && sectionIds.includes(hash) ? hash : fallback;
  });
  const [showFloatingDock, setShowFloatingDock] = useState(false);
  const [showBackToTop, setShowBackToTop] = useState(false);

  const clickLockRef = useRef<ClickLockState | null>(null);
  const rafRef = useRef<number | null>(null);

  const clearLock = useCallback(() => {
    const lock = clickLockRef.current;
    if (lock?.timerId !== null && lock?.timerId !== undefined) {
      window.clearTimeout(lock.timerId);
    }
    clickLockRef.current = null;
  }, []);

  const startLock = useCallback(
    (targetId: string, durationMs: number) => {
      clearLock();
      const timerId = window.setTimeout(() => {
        const lock = clickLockRef.current;
        if (!lock || lock.targetId !== targetId) return;
        lock.phase = "settled";
        lock.settledY = getCurrentScrollY();
        lock.timerId = null;
      }, durationMs);

      clickLockRef.current = {
        targetId,
        phase: "animating",
        settledY: null,
        timerId,
      };
    },
    [clearLock],
  );

  const syncScrollState = useCallback(() => {
    const ids = sectionIdsRef.current;
    // Batch all DOM layout reads first before writing style.transform to prevent layout thrashing.
    const scrollY = getCurrentScrollY();
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    const docHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body?.scrollHeight ?? 0,
    );
    const maxScroll = Math.max(1, docHeight - viewportHeight);
    const progress =
      docHeight <= viewportHeight ? 1 : Math.min(1, Math.max(0, scrollY / maxScroll));
    const scaleTransform = `scaleX(${progress})`;

    const atBottom = scrollY + viewportHeight >= docHeight - 40;
    const nextBackToTop = scrollY > 320;
    let nextFloatingDock = scrollY > 300;
    const outlineEl = outlineRef.current;
    if (outlineEl && outlineEl.offsetParent !== null) {
      nextFloatingDock = outlineEl.getBoundingClientRect().bottom <= 120;
    }
    if (atBottom) {
      nextFloatingDock = false;
    }

    let nextActive: string | null = null;
    const lock = clickLockRef.current;
    let lockBlocksActive = false;
    if (lock) {
      if (lock.phase === "animating") {
        lockBlocksActive = true;
      } else if (lock.settledY !== null && Math.abs(scrollY - lock.settledY) <= 24) {
        lockBlocksActive = true;
      } else {
        clearLock();
      }
    }

    if (!lockBlocksActive && ids.length > 0) {
      nextActive = ids[0];
      if (scrollY <= 24) {
        nextActive = ids[0];
      } else if (atBottom) {
        // Short final sections cannot reach the top activation line on tall screens.
        nextActive = ids[ids.length - 1];
      } else {
        const activationOffset = window.innerWidth >= 1024 ? 140 : 168;
        for (let i = ids.length - 1; i >= 0; i -= 1) {
          const el = document.getElementById(ids[i]);
          if (el && el.getBoundingClientRect().top <= activationOffset) {
            nextActive = ids[i];
            break;
          }
        }
      }
    }

    // Batch DOM writes after all layout reads complete.
    if (desktopProgressRef.current) {
      desktopProgressRef.current.style.transform = scaleTransform;
    }
    if (mobileProgressRef.current) {
      mobileProgressRef.current.style.transform = scaleTransform;
    }

    setShowBackToTop((prev) => (prev === nextBackToTop ? prev : nextBackToTop));
    setShowFloatingDock((prev) => (prev === nextFloatingDock ? prev : nextFloatingDock));
    if (nextActive !== null) {
      setActiveId((prev) => (prev === nextActive ? prev : nextActive));
    }
  }, [clearLock, desktopProgressRef, mobileProgressRef, outlineRef]);

  const jumpToSection = useCallback(
    (id: string, options?: JumpToSectionOptions) => {
      if (typeof window === "undefined") return;
      const ids = sectionIdsRef.current;
      if (!ids.includes(id)) return;
      const el = document.getElementById(id);
      if (!el) return;

      const behavior: ScrollBehavior =
        options?.behavior ?? (prefersReducedMotion() ? "auto" : "smooth");

      setActiveId(id);
      startLock(id, behavior === "auto" ? 80 : 850);

      if (options?.updateHash !== false && window.location.hash !== `#${id}`) {
        window.history.replaceState(null, "", `#${id}`);
      }

      el.scrollIntoView({ behavior, block: "start" });
    },
    [startLock],
  );

  const scrollToTop = useCallback(() => {
    if (typeof window === "undefined") return;
    const firstId = sectionIdsRef.current[0] ?? "";
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";

    if (firstId) {
      setActiveId(firstId);
      startLock(firstId, behavior === "auto" ? 80 : 850);
    } else {
      clearLock();
    }

    if (window.location.hash) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }

    window.scrollTo({ top: 0, behavior });
  }, [clearLock, startLock]);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const scheduleSync = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        syncScrollState();
      });
    };

    const handleScrollEnd = () => {
      const lock = clickLockRef.current;
      if (!lock || lock.phase !== "animating") return;
      if (lock.timerId !== null) {
        window.clearTimeout(lock.timerId);
        lock.timerId = null;
      }
      lock.phase = "settled";
      lock.settledY = getCurrentScrollY();
    };

    const handleManualGesture = () => {
      if (clickLockRef.current) {
        clearLock();
        scheduleSync();
      }
    };

    const handleHashChange = () => {
      const hash = window.location.hash.slice(1);
      if (hash && sectionIdsRef.current.includes(hash)) {
        jumpToSection(hash, { updateHash: false });
      }
    };

    let initSyncTimer: number | null = null;
    const initialHash = window.location.hash.slice(1);
    if (initialHash && sectionIdsRef.current.includes(initialHash)) {
      jumpToSection(initialHash, { updateHash: false, behavior: "auto" });
      scheduleSync();
    } else {
      const fallback = sectionIdsRef.current[0] ?? "";
      setActiveId((prev) => (sectionIdsRef.current.includes(prev) ? prev : fallback));
      // Defer scrollY check past first paint so mount commit never triggers a forced reflow.
      initSyncTimer = window.setTimeout(() => {
        initSyncTimer = null;
        if (getCurrentScrollY() > 24) {
          scheduleSync();
        }
      }, 50);
    }

    window.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("wheel", handleManualGesture, { passive: true });
    window.addEventListener("touchmove", handleManualGesture, { passive: true });
    window.addEventListener("hashchange", handleHashChange);
    if ("onscrollend" in window) {
      window.addEventListener("scrollend", handleScrollEnd, { passive: true });
    }

    return () => {
      if (initSyncTimer !== null) {
        window.clearTimeout(initSyncTimer);
      }
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      clearLock();
      window.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("wheel", handleManualGesture);
      window.removeEventListener("touchmove", handleManualGesture);
      window.removeEventListener("hashchange", handleHashChange);
      if ("onscrollend" in window) {
        window.removeEventListener("scrollend", handleScrollEnd);
      }
    };
  }, [clearLock, idsKey, jumpToSection, syncScrollState]);

  const resolvedActiveId = sectionIds.includes(activeId) ? activeId : (sectionIds[0] ?? "");

  return {
    activeId: resolvedActiveId,
    showFloatingDock,
    showBackToTop,
    jumpToSection,
    scrollToTop,
  };
}
