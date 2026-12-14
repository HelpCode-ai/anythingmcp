import {
  acceptedTestAnswer,
  connectorHealthcheckOkWhen,
  describeHealthcheckOkWhenProblems,
  healthcheckOkWhenRules,
} from './healthcheck-ok.util';
import { getAdapter } from '../adapters/catalog';

/**
 * Answers recorded from an Odoo 19 server at GET /doc-bearer/res.country.state.json:
 * a valid API key of an internal user outside the "Technical Documentation"
 * group, and a key Odoo does not know.
 */
const ODOO_ACCESS_ERROR = {
  name: 'odoo.exceptions.AccessError',
  message: 'This page is only accessible to Technical Documentation users.',
  arguments: ['This page is only accessible to Technical Documentation users.'],
  context: {},
  debug: 'Traceback (most recent call last): ...',
};
const ODOO_INVALID_KEY = {
  name: 'werkzeug.exceptions.Unauthorized',
  message: 'Invalid apikey',
  arguments: ['Invalid apikey', 401],
  context: {},
};
const RULES = [{ status: 403, path: 'name', equals: 'odoo.exceptions.AccessError', note: 'Odoo accepted the key.' }];

function httpError(status: number, data: unknown) {
  return Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
}

describe('acceptedTestAnswer', () => {
  it('matches the status together with the body field', () => {
    expect(acceptedTestAnswer(httpError(403, ODOO_ACCESS_ERROR), RULES)).toEqual(RULES[0]);
  });

  it('reads a body that arrived as text', () => {
    expect(acceptedTestAnswer(httpError(403, JSON.stringify(ODOO_ACCESS_ERROR)), RULES)).toEqual(RULES[0]);
  });

  it('does not match a refused key', () => {
    expect(acceptedTestAnswer(httpError(401, ODOO_INVALID_KEY), RULES)).toBeNull();
  });

  it('does not match the status with another body, or the body with another status', () => {
    expect(acceptedTestAnswer(httpError(403, { name: 'odoo.exceptions.AccessDenied' }), RULES)).toBeNull();
    expect(acceptedTestAnswer(httpError(403, 'Forbidden'), RULES)).toBeNull();
    expect(acceptedTestAnswer(httpError(403, undefined), RULES)).toBeNull();
    expect(acceptedTestAnswer(httpError(500, ODOO_ACCESS_ERROR), RULES)).toBeNull();
  });

  it('does not match errors without an HTTP answer, or without rules', () => {
    expect(acceptedTestAnswer(new Error('getaddrinfo ENOTFOUND example.odoo.com'), RULES)).toBeNull();
    expect(acceptedTestAnswer(httpError(403, ODOO_ACCESS_ERROR), undefined)).toBeNull();
    expect(acceptedTestAnswer(httpError(403, ODOO_ACCESS_ERROR), [])).toBeNull();
  });

  it('ignores rules that have no status or no path', () => {
    expect(healthcheckOkWhenRules([{ status: 403 }, { path: 'name' }, { status: 200, path: 'name' }, 'x', null])).toEqual([]);
    expect(acceptedTestAnswer(httpError(403, ODOO_ACCESS_ERROR), [{ status: 403 }])).toBeNull();
  });
});

describe('describeHealthcheckOkWhenProblems', () => {
  it('accepts well-formed rules and no rules', () => {
    expect(describeHealthcheckOkWhenProblems(RULES)).toEqual([]);
    expect(describeHealthcheckOkWhenProblems(RULES[0])).toEqual([]);
    expect(describeHealthcheckOkWhenProblems(undefined)).toEqual([]);
  });

  it('names what is wrong', () => {
    expect(
      describeHealthcheckOkWhenProblems([
        { path: 'name' },
        { status: 200, path: 'name' },
        { status: 403 },
        { status: 403, path: 'name', matches: '(', note: ' ', extra: true },
        'nope',
      ]),
    ).toEqual([
      'healthcheckOkWhen[0].status must be an HTTP error status (400-599)',
      'healthcheckOkWhen[1].status must be an HTTP error status (400-599)',
      'healthcheckOkWhen[2].path must be a non-empty string',
      'healthcheckOkWhen[3].matches is not a valid regular expression',
      'healthcheckOkWhen[3].note must be a non-empty string',
      'healthcheckOkWhen[3].extra is not a known field',
      'healthcheckOkWhen[4] must be an object',
    ]);
  });
});

describe('connectorHealthcheckOkWhen', () => {
  const catalogRules = (getAdapter('odoo')?.connector.config as { healthcheckOkWhen?: unknown }).healthcheckOkWhen;

  it('a catalog connector without rules of its own follows its adapter', () => {
    expect(catalogRules).toBeDefined();
    expect(connectorHealthcheckOkWhen({ adapterSlug: 'odoo' })).toEqual(catalogRules);
  });

  it("the connector's own rules win, an empty list included", () => {
    expect(connectorHealthcheckOkWhen({ adapterSlug: 'odoo', healthcheckOkWhen: [] })).toEqual([]);
    expect(connectorHealthcheckOkWhen({ adapterSlug: 'odoo', healthcheckOkWhen: RULES })).toEqual(RULES);
  });

  it('is undefined for a connector with no catalog adapter and no rules', () => {
    expect(connectorHealthcheckOkWhen({})).toBeUndefined();
    expect(connectorHealthcheckOkWhen(null)).toBeUndefined();
    expect(connectorHealthcheckOkWhen({ adapterSlug: 'no-such-adapter' })).toBeUndefined();
  });

  it("the Odoo adapter's rules are well-formed and accept only the access error", () => {
    expect(describeHealthcheckOkWhenProblems(catalogRules)).toEqual([]);
    expect(acceptedTestAnswer(httpError(403, ODOO_ACCESS_ERROR), catalogRules)).not.toBeNull();
    expect(acceptedTestAnswer(httpError(401, ODOO_INVALID_KEY), catalogRules)).toBeNull();
  });
});
