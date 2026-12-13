import { mcpAuthMode } from './mcp-auth-mode';

describe('mcpAuthMode', () => {
  it('defaults to oauth2 when unset or empty, never to none', () => {
    expect(mcpAuthMode(undefined)).toBe('oauth2');
    expect(mcpAuthMode(null)).toBe('oauth2');
    expect(mcpAuthMode('')).toBe('oauth2');
    expect(mcpAuthMode('  ')).toBe('oauth2');
  });

  it('keeps an explicit choice, none included', () => {
    for (const m of ['none', 'legacy', 'oauth2', 'both']) expect(mcpAuthMode(m)).toBe(m);
  });
});
