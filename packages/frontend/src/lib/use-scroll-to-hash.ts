'use client';

import { useEffect } from 'react';

/** Long enough for the panels of a page to load, short enough not to surprise anybody. */
const SETTLE_MS = 5000;

/**
 * Brings the element of a `#id` link into view when it, or what is above it,
 * appears only after its data has loaded: the browser scrolls once, too early.
 * It stops as soon as the reader does something.
 */
export function useScrollToHash(id: string, ready: boolean) {
  useEffect(() => {
    const target = document.getElementById(id);
    const page = target?.closest('main') ?? null;
    if (!ready || !target || !page || window.location.hash !== `#${id}`) return;
    const observer = new ResizeObserver(() => target.scrollIntoView({ block: 'center' }));
    for (const part of page.children) observer.observe(part);
    const stop = () => observer.disconnect();
    const timer = setTimeout(stop, SETTLE_MS);
    const events = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
    for (const event of events) window.addEventListener(event, stop, { once: true, passive: true });
    return () => {
      stop();
      clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, stop);
    };
  }, [id, ready]);
}
