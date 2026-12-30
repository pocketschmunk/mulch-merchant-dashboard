import { useEffect, useRef } from 'react';

export const BUSINESS_DATA_INACTIVITY_MS = 60_000;
export const BUSINESS_DATA_COOLDOWN_MS = 2_000;

export type BusinessRefreshTrigger = 'open' | 'visibility' | 'focus' | 'pageshow' | 'online' | 'activity';

export interface BusinessRefreshState {
  lastLoadedAt: number;
  lastActiveAt: number;
  lastTriggeredAt: number;
  hiddenAt: number | null;
  pending: boolean;
}

export function createBusinessRefreshState(now = Date.now()): BusinessRefreshState {
  return {
    lastLoadedAt: now,
    lastActiveAt: now,
    lastTriggeredAt: 0,
    hiddenAt: null,
    pending: false,
  };
}

export function markBusinessRefreshHidden(state: BusinessRefreshState, now = Date.now()): void {
  if (state.hiddenAt === null) state.hiddenAt = now;
}

export function shouldRunBusinessRefresh(
  state: BusinessRefreshState,
  trigger: BusinessRefreshTrigger,
  options: {
    visible: boolean;
    now?: number;
    inactivityMs?: number;
    cooldownMs?: number;
    persisted?: boolean;
  },
): boolean {
  const now = options.now ?? Date.now();
  const inactivityMs = options.inactivityMs ?? BUSINESS_DATA_INACTIVITY_MS;
  const cooldownMs = options.cooldownMs ?? BUSINESS_DATA_COOLDOWN_MS;
  if (!options.visible || state.pending) return false;
  if (trigger === 'open') return true;
  if (state.lastTriggeredAt > 0 && now - state.lastTriggeredAt < cooldownMs) return false;
  if (trigger === 'pageshow' && options.persisted) return true;
  if (trigger === 'online') return now - state.lastLoadedAt >= cooldownMs;
  const inactiveSinceLoad = now - state.lastLoadedAt >= inactivityMs;
  const awayWhileHidden = state.hiddenAt !== null && now - state.hiddenAt >= inactivityMs;
  if (trigger === 'activity') {
    const idleInForeground = now - state.lastActiveAt >= inactivityMs;
    return idleInForeground && inactiveSinceLoad;
  }
  return inactiveSinceLoad || awayWhileHidden;
}

export function beginBusinessRefresh(state: BusinessRefreshState, now = Date.now()): void {
  state.pending = true;
  state.lastTriggeredAt = now;
  state.lastActiveAt = now;
  state.hiddenAt = null;
}

export function finishBusinessRefresh(state: BusinessRefreshState, succeeded: boolean, now = Date.now()): void {
  state.pending = false;
  state.lastActiveAt = now;
  if (succeeded) state.lastLoadedAt = now;
}

const isDocumentVisible = () => typeof document !== 'undefined' && document.visibilityState === 'visible';

/**
 * Refreshes a business-data dashboard whenever the view/app is opened (optional via `runOnMount`)
 * and whenever the user returns or resumes interaction after inactivity.
 * Hidden tabs never initiate requests, and rapid return events are deduplicated.
 */
export function useBusinessDataRefresh(
  refresh: (trigger: BusinessRefreshTrigger) => void | Promise<void>,
  options: {
    enabled?: boolean;
    runOnMount?: boolean;
    inactivityMs?: number;
    scopeKey?: string;
  } = {},
): void {
  const { enabled = true, runOnMount = false, inactivityMs = BUSINESS_DATA_INACTIVITY_MS, scopeKey = '' } = options;
  const callback = useRef(refresh);
  callback.current = refresh;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') return;
    let active = true;
    const state = createBusinessRefreshState(Date.now());
    if (!isDocumentVisible()) markBusinessRefreshHidden(state, Date.now());

    async function maybeRun(trigger: BusinessRefreshTrigger, persisted = false) {
      if (!active) return;
      const now = Date.now();
      const visible = isDocumentVisible();
      if (!shouldRunBusinessRefresh(state, trigger, { visible, now, inactivityMs, persisted })) {
        if (visible && trigger === 'activity') state.lastActiveAt = now;
        if (visible && (trigger === 'visibility' || trigger === 'focus' || trigger === 'pageshow')) state.hiddenAt = null;
        return;
      }
      beginBusinessRefresh(state, now);
      let ok = false;
      try {
        await callback.current(trigger);
        ok = true;
      } catch {
        // Callers own error state; keep lastLoadedAt intact so a later return can retry.
      } finally {
        if (active) finishBusinessRefresh(state, ok, Date.now());
      }
    }

    if (runOnMount) {
      void maybeRun('open');
    }

    const onVisibility = () => {
      if (!isDocumentVisible()) {
        markBusinessRefreshHidden(state, Date.now());
        return;
      }
      void maybeRun('visibility');
    };
    const onFocus = () => { void maybeRun('focus'); };
    const onPageShow = (event: PageTransitionEvent) => { void maybeRun('pageshow', event.persisted === true); };
    const onOnline = () => { void maybeRun('online'); };
    const onActivity = () => { void maybeRun('activity'); };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    window.addEventListener('pointerdown', onActivity, { passive: true });
    window.addEventListener('keydown', onActivity, { passive: true });

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
    };
  }, [enabled, runOnMount, inactivityMs, scopeKey]);
}
