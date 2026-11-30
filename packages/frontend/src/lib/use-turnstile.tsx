'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * Cloudflare Turnstile for the sign-in, sign-up and forgot-password forms.
 *
 * Off (no script, no widget, no token) unless the backend reports a site key
 * in /health/server-info, so one image works with and without Turnstile.
 *
 * The widget runs in "execute" mode with the "interaction-only" appearance:
 * nothing shows unless Cloudflare wants the visitor to click, and a fresh
 * token is requested right before each request (`getToken`), because a token
 * is good for one check only and the Cloud sign-up sends two requests in a
 * row (sign-up, then sign-in).
 */

interface TurnstileApi {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  execute: (widgetId: string) => void;
  reset: (widgetId: string) => void;
  remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
/** How long to wait for a token, including a challenge the visitor has to click. */
const TOKEN_TIMEOUT_MS = 60_000;

let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'));
  if (window.turnstile) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => {
        scriptPromise = null;
        script.remove();
        reject(new Error('Turnstile script failed to load'));
      };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

type Pending = { resolve: (token: string) => void; reject: (err: Error) => void };

export function useTurnstile(siteKey: string | null | undefined): {
  /** The widget's container: render it inside the form (null when off). */
  widget: ReactNode;
  /** A fresh token, or undefined when Turnstile is off or the widget failed (the backend then answers). */
  getToken: () => Promise<string | undefined>;
} {
  // State, not a ref: the form (and so the container) can mount after the
  // site key is known, and the widget is rendered once both are there.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const widgetId = useRef<string | null>(null);
  const ready = useRef<Promise<string | null> | null>(null);
  const pending = useRef<Pending | null>(null);

  useEffect(() => {
    if (!siteKey || !container) return;
    let cancelled = false;
    ready.current = loadScript()
      .then(() => {
        if (cancelled || !window.turnstile) return null;
        widgetId.current = window.turnstile.render(container, {
          sitekey: siteKey,
          execution: 'execute',
          appearance: 'interaction-only',
          callback: (token: string) => {
            pending.current?.resolve(token);
            pending.current = null;
          },
          'error-callback': () => {
            pending.current?.reject(new Error('Turnstile error'));
            pending.current = null;
            // Handled here: no retry loop of the widget's own.
            return true;
          },
          'timeout-callback': () => {
            pending.current?.reject(new Error('Turnstile timeout'));
            pending.current = null;
          },
        });
        return widgetId.current;
      })
      .catch(() => null);
    return () => {
      cancelled = true;
      pending.current?.reject(new Error('Turnstile removed'));
      pending.current = null;
      if (widgetId.current && window.turnstile) {
        try {
          window.turnstile.remove(widgetId.current);
        } catch {
          // Already gone.
        }
      }
      widgetId.current = null;
      ready.current = null;
    };
  }, [siteKey, container]);

  const getToken = useCallback(async (): Promise<string | undefined> => {
    if (!siteKey) return undefined;
    const id = await (ready.current ?? Promise.resolve(null));
    const api = window.turnstile;
    if (!id || !api) return undefined;
    try {
      return await new Promise<string>((resolve, reject) => {
        pending.current?.reject(new Error('Turnstile superseded'));
        const timer = window.setTimeout(() => {
          if (pending.current?.resolve === done) pending.current = null;
          reject(new Error('Turnstile timeout'));
        }, TOKEN_TIMEOUT_MS);
        const done = (token: string) => {
          window.clearTimeout(timer);
          resolve(token);
        };
        pending.current = {
          resolve: done,
          reject: (err) => {
            window.clearTimeout(timer);
            reject(err);
          },
        };
        api.reset(id);
        api.execute(id);
      });
    } catch {
      return undefined;
    }
  }, [siteKey]);

  const widget = siteKey ? <div ref={setContainer} className="flex justify-center empty:hidden" /> : null;
  return { widget, getToken };
}
