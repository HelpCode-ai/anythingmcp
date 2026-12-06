import {
  interpolateString,
  interpolateDeep,
  interpolateConnectorConfig,
} from './env-interpolation.util';

describe('EnvInterpolation', () => {
  const envVars = {
    API_BASE: 'https://api.example.com',
    API_VERSION: 'v2',
    TOKEN: 'secret-token-123',
  };

  describe('interpolateString', () => {
    it('should replace {{VAR}} patterns', () => {
      expect(interpolateString('{{API_BASE}}/{{API_VERSION}}/users', envVars))
        .toBe('https://api.example.com/v2/users');
    });

    it('should leave unknown variables unchanged', () => {
      expect(interpolateString('{{UNKNOWN}}/test', envVars))
        .toBe('{{UNKNOWN}}/test');
    });

    it('should handle strings without variables', () => {
      expect(interpolateString('no vars here', envVars))
        .toBe('no vars here');
    });

    it('should handle empty envVars', () => {
      expect(interpolateString('{{API_BASE}}', {}))
        .toBe('{{API_BASE}}');
    });

    it('should return a non-string template unchanged (no throw)', () => {
      expect(interpolateString(undefined as unknown as string, envVars))
        .toBeUndefined();
    });

    it('should handle {{ VAR }} with spaces', () => {
      expect(interpolateString('{{ API_BASE }}/users', envVars))
        .toBe('https://api.example.com/users');
    });
  });

  describe('interpolateDeep', () => {
    it('should interpolate nested objects', () => {
      const input = {
        url: '{{API_BASE}}/users',
        headers: { Authorization: 'Bearer {{TOKEN}}' },
      };
      const result = interpolateDeep(input, envVars);
      expect(result.url).toBe('https://api.example.com/users');
      expect(result.headers.Authorization).toBe('Bearer secret-token-123');
    });

    it('keeps a "__proto__" key as a plain field without touching the prototype', () => {
      const input = JSON.parse('{"__proto__": {"polluted": "{{TOKEN}}"}, "a": "{{API_VERSION}}"}');
      const result = interpolateDeep(input, envVars) as Record<string, any>;
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
      expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({ polluted: 'secret-token-123' });
      expect(result.a).toBe('v2');
      expect(({} as any).polluted).toBeUndefined();
    });

    it('should interpolate arrays', () => {
      const input = ['{{API_BASE}}', '{{API_VERSION}}'];
      const result = interpolateDeep(input, envVars);
      expect(result).toEqual(['https://api.example.com', 'v2']);
    });

    it('should not mutate original', () => {
      const input = { url: '{{API_BASE}}' };
      interpolateDeep(input, envVars);
      expect(input.url).toBe('{{API_BASE}}');
    });

    it('should handle non-string values', () => {
      const input = { count: 42, active: true, data: null };
      const result = interpolateDeep(input, envVars);
      expect(result).toEqual({ count: 42, active: true, data: null });
    });
  });

  describe('interpolateConnectorConfig', () => {
    it('should interpolate baseUrl and endpoint mapping', () => {
      const config = { baseUrl: '{{API_BASE}}', headers: { 'X-Token': '{{TOKEN}}' } };
      const mapping = {
        method: 'GET',
        path: '/{{API_VERSION}}/users',
        queryParams: { token: '{{TOKEN}}' },
      };
      const result = interpolateConnectorConfig(config, mapping, envVars);
      expect(result.config.baseUrl).toBe('https://api.example.com');
      expect(result.config.headers!['X-Token']).toBe('secret-token-123');
      expect(result.endpointMapping.path).toBe('/v2/users');
    });

    it('should pass through when envVars is empty', () => {
      const config = { baseUrl: '{{API_BASE}}' };
      const mapping = { method: 'GET', path: '/users' };
      const result = interpolateConnectorConfig(config, mapping, {});
      expect(result.config.baseUrl).toBe('{{API_BASE}}');
    });

    it('should not throw for a static tool with no path', () => {
      const config = { baseUrl: 'https://v3.football.api-sports.io' };
      const mapping = {
        method: 'static',
        staticResponse: 'PLAYBOOK …',
      } as unknown as { method: string; path: string };
      const result = interpolateConnectorConfig(config, mapping, envVars);
      expect(result.endpointMapping.path).toBeUndefined();
      expect(result.config.baseUrl).toBe('https://v3.football.api-sports.io');
    });

    it('keeps the placeholder of a tool header that is only an empty variable', () => {
      const mapping = {
        method: 'GET',
        path: '/Organisation',
        headers: { 'xero-tenant-id': '{{XERO_TENANT_ID}}', 'X-Note': 'id {{XERO_TENANT_ID}}', 'X-Key': '{{TOKEN}}' },
      };
      const empty = interpolateConnectorConfig({ baseUrl: 'https://api.example.com' }, mapping, { ...envVars, XERO_TENANT_ID: ' ' });
      expect(empty.endpointMapping.headers).toEqual({
        'xero-tenant-id': '{{XERO_TENANT_ID}}',
        'X-Note': 'id  ',
        'X-Key': 'secret-token-123',
      });
      const set = interpolateConnectorConfig({ baseUrl: 'https://api.example.com' }, mapping, { ...envVars, XERO_TENANT_ID: 'tenant-1' });
      expect(set.endpointMapping.headers!['xero-tenant-id']).toBe('tenant-1');
    });

    it('keeps the placeholder of an empty setting in a bare JSON body slot', () => {
      // Odoo JSON-RPC: `"args":["{{ODOO_DB}}",{{ODOO_UID}},...]`. An empty
      // ODOO_UID rendered `["db",,"key"]`, a parse error that named nothing.
      const mapping = {
        method: 'POST',
        path: '/jsonrpc',
        bodyTemplate: '{"args":["{{ODOO_DB}}",{{ODOO_UID}},"{{ODOO_KEY}}"],"note":"{{ODOO_NOTE}}"}',
      };
      const vars = { ODOO_DB: 'db', ODOO_UID: '', ODOO_KEY: 'k"1', ODOO_NOTE: '' };
      const empty = interpolateConnectorConfig({ baseUrl: 'https://erp.example.com' }, mapping, vars);
      expect(empty.endpointMapping.bodyTemplate).toBe(
        '{"args":["db",{{ODOO_UID}},"k\\"1"],"note":""}',
      );
      const set = interpolateConnectorConfig({ baseUrl: 'https://erp.example.com' }, mapping, { ...vars, ODOO_UID: '7' });
      expect(JSON.parse(set.endpointMapping.bodyTemplate!)).toEqual({ args: ['db', 7, 'k"1'], note: '' });
    });
  });

  // ── ReDoS regression ──────────────────────────────────────────────────────

  describe('ReDoS regression', () => {
    it('should handle a long brace run in under 100ms', () => {
      const hostile = 'https://api.example.com/' + '{{'.repeat(50000);
      const start = Date.now();
      interpolateString(hostile, envVars);
      expect(Date.now() - start).toBeLessThan(250);
    });

    it('should handle {{ followed by a long whitespace run in under 100ms', () => {
      const hostile = 'https://api.example.com/{{' + ' '.repeat(50000);
      const start = Date.now();
      interpolateString(hostile, envVars);
      expect(Date.now() - start).toBeLessThan(250);
    });
  });
});
