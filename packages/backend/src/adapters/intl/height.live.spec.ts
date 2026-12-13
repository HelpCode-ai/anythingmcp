import * as adapter from './height.json';
const a = adapter as unknown as {
  unlisted?: boolean;
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string> };
};
describe('height adapter — static spec conformance', () => {
  // Unlisted since Dec 2026: Height has shut down (height.app and
  // api.height.app no longer complete a TLS handshake).
  it('is unlisted', () => expect(a.unlisted).toBe(true));
  it('api.height.app', () => expect(a.connector.baseUrl).toBe('https://api.height.app'));
  it('api-key prefix (NOT Bearer)', () => expect(a.connector.authConfig.apiKey).toBe('api-key {{HEIGHT_API_KEY}}'));
});
