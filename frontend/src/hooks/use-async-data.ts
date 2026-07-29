import { useCallback, useEffect, useRef, useState } from "react";

export type AsyncState<T> = {
  data: T | null;
  error: unknown;
  /** True while any load is running (including a refetch). */
  loading: boolean;
  /** True only for the very first load, when nothing is on screen yet. */
  initialLoading: boolean;
  refetch: () => void;
  setData: (updater: T | ((current: T | null) => T)) => void;
};

/**
 * Minimal data-loading hook used by every screen.
 * A run id guards against stale responses overwriting fresher ones.
 */
export function useAsyncData<T>(loader: () => Promise<T>, deps: unknown[]): AsyncState<T> {
  const [data, setDataState] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const runId = useRef(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    const current = ++runId.current;
    let cancelled = false;
    setLoading(true);
    loaderRef
      .current()
      .then((result) => {
        if (cancelled || current !== runId.current) return;
        setDataState(result);
        setError(null);
      })
      .catch((err) => {
        if (cancelled || current !== runId.current) return;
        setError(err);
      })
      .finally(() => {
        if (cancelled || current !== runId.current) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const refetch = useCallback(() => setNonce((n) => n + 1), []);
  const setData = useCallback((updater: T | ((current: T | null) => T)) => {
    setDataState((current) =>
      typeof updater === "function" ? (updater as (c: T | null) => T)(current) : updater,
    );
  }, []);

  return { data, error, loading, initialLoading: loading && data === null, refetch, setData };
}
