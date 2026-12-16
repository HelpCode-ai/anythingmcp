import { AxiosError, AxiosHeaders } from 'axios';
import { withNoRefreshTokenHint } from './rest.engine';

/**
 * A browser-authorized OAuth 2 connector without a refresh token cannot renew
 * its access token: a 401 then carries a hint that says why and what to do.
 */
function httpError(status: number): AxiosError {
  const headers = new AxiosHeaders();
  return new AxiosError('Request failed', 'ERR_BAD_REQUEST', { headers } as any, {}, {
    status,
    statusText: '',
    headers: {},
    config: { headers } as any,
    data: { error: 'invalid_token' },
  });
}

const AUTH_CODE = {
  authorizationUrl: 'https://id.example.test/authorize',
  tokenUrl: 'https://id.example.test/token',
  accessToken: 'tok',
};

describe('withNoRefreshTokenHint', () => {
  it('explains a 401 of an authorization-code connector with no refresh token', () => {
    const err = withNoRefreshTokenHint(httpError(401), 'OAUTH2', AUTH_CODE) as any;
    expect(err.hint).toMatch(/issued no refresh token/);
    expect(err.hint).toMatch(/offline_access/);
  });

  it('keeps a hint the error already carries', () => {
    const refused = Object.assign(httpError(401), { hint: 'Own hint.' });
    expect((withNoRefreshTokenHint(refused, 'OAUTH2', AUTH_CODE) as any).hint).toMatch(
      /^Own hint\. The provider issued no refresh token/,
    );
  });

  it('adds nothing when a refresh token is stored', () => {
    const err = withNoRefreshTokenHint(httpError(401), 'OAUTH2', { ...AUTH_CODE, refreshToken: 'rt' }) as any;
    expect(err.hint).toBeUndefined();
  });

  it('adds nothing for machine grants, pasted tokens, other statuses and other auth types', () => {
    const machine = { ...AUTH_CODE, grant: 'client_credentials' };
    expect((withNoRefreshTokenHint(httpError(401), 'OAUTH2', machine) as any).hint).toBeUndefined();
    const pasted = { tokenUrl: AUTH_CODE.tokenUrl, accessToken: 'tok' };
    expect((withNoRefreshTokenHint(httpError(401), 'OAUTH2', pasted) as any).hint).toBeUndefined();
    expect((withNoRefreshTokenHint(httpError(403), 'OAUTH2', AUTH_CODE) as any).hint).toBeUndefined();
    expect((withNoRefreshTokenHint(httpError(401), 'BEARER_TOKEN', AUTH_CODE) as any).hint).toBeUndefined();
    expect(withNoRefreshTokenHint(undefined, 'OAUTH2', AUTH_CODE)).toBeUndefined();
  });
});
