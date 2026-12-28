import { expect, test } from '@playwright/test';
import type { Event } from '@sentry/nextjs';
import {
  BROWSER_IGNORE_ERRORS,
  BROWSER_TRACE_PROPAGATION_TARGETS,
  beforeSendBrowser,
  isForeignStackError,
  isInjectedScriptError,
} from '../../src/lib/sentry-scrub';

/**
 * Errors thrown entirely inside scripts the browser injected (Chrome on iOS
 * translating /login, ANYTHINGMCP-CLOUD-FRONTEND-9 and -A) never reach Sentry.
 * Anything with a frame in one of our chunks, or without a stack, still does.
 */

const withFrames = (...filenames: Array<string | undefined>): Event => ({
  exception: { values: [{ type: 'RangeError', value: 'x', stacktrace: { frames: filenames.map((filename) => ({ filename })) } }] },
});

test.describe('injected-script errors', () => {
  test('drops an error whose whole stack is the page itself', () => {
    expect(isInjectedScriptError(withFrames('app:///login', 'app:///login'))).toBe(true);
    expect(isInjectedScriptError(withFrames(undefined))).toBe(true);
    expect(beforeSendBrowser(withFrames('app:///login'))).toBeNull();
  });

  test('keeps an error with a frame in one of our chunks', () => {
    const ours = withFrames('app:///login', 'app:///_next/static/chunks/0abc.js');
    expect(isInjectedScriptError(ours)).toBe(false);
    expect(beforeSendBrowser(ours)).not.toBeNull();
  });

  test('keeps an error without a stack', () => {
    expect(isInjectedScriptError({ exception: { values: [{ type: 'Error', value: 'La' }] } })).toBe(false);
    expect(isInjectedScriptError({})).toBe(false);
  });
});

test.describe('foreign-stack errors', () => {
  // Raw stacks, outermost frame first, as beforeSend sees them.
  test('drops an inline script injected through GTM (ANYTHINGMCP-CLOUD-FRONTEND-19, -1A, -1B)', () => {
    const injected = withFrames('app:///gtm.js', 'app:///connectors/store', '<anonymous>');
    expect(isForeignStackError(injected)).toBe(true);
    expect(beforeSendBrowser(injected)).toBeNull();
  });

  test("does not count the Sentry SDK's own wrapper as our code", () => {
    const wrapped = withFrames('app:///_next/static/chunks/sentry.js', 'app:///gtm.js', '<anonymous>');
    expect(isForeignStackError(wrapped)).toBe(true);
  });

  test('keeps an error with a frame in one of our chunks', () => {
    const ours = withFrames('app:///gtm.js', 'app:///_next/static/chunks/0abc.js', 'app:///connectors/store');
    expect(isForeignStackError(ours)).toBe(false);
    expect(beforeSendBrowser(ours)).not.toBeNull();
    expect(isForeignStackError(withFrames('app:///_next/static/chunks/0abc.js'))).toBe(false);
  });

  test('keeps an error without a stack', () => {
    expect(isForeignStackError({ exception: { values: [{ type: 'Error', value: 'x' }] } })).toBe(false);
  });
});

test.describe('ignored browser messages', () => {
  const ignored = (message: string) =>
    BROWSER_IGNORE_ERRORS.some((p) => (typeof p === 'string' ? message.includes(p) : p.test(message)));

  test('drops a blocked Google Tag Manager beacon', () => {
    expect(ignored('Failed to fetch (ad.doubleclick.net)')).toBe(true);
    expect(ignored('Failed to fetch (www.google-analytics.com)')).toBe(true);
    expect(ignored('Failed to fetch (analytics.google.com)')).toBe(true);
    expect(ignored('Failed to fetch (region1.analytics.google.com)')).toBe(true);
    expect(ignored('Failed to fetch (www.google.com)')).toBe(true);
  });

  test('drops a React Server Components stream cut by the network (minified #412)', () => {
    expect(ignored('Minified React error #412; visit https://react.dev/errors/412 for the full message or use the non-minified dev environment for full errors and additional helpful warnings.')).toBe(true);
    expect(ignored('Connection closed.')).toBe(true);
    expect(ignored('Minified React error #418; visit https://react.dev/errors/418')).toBe(false);
  });

  test('keeps a failed fetch to our own API', () => {
    expect(ignored('Failed to fetch (cloud.anythingmcp.com)')).toBe(false);
    expect(ignored('Failed to fetch')).toBe(false);
    expect(ignored('Failed to fetch (google.com)')).toBe(false);
    expect(ignored('Failed to fetch (accounts.google.com)')).toBe(false);
  });
});

test.describe('trace propagation', () => {
  test('the browser sends no trace headers, so the backend starts no spans', () => {
    expect(BROWSER_TRACE_PROPAGATION_TARGETS).toEqual([]);
  });
});
