import axios from 'axios';
import { RestEngine } from './rest.engine';
import { OAuth2TokenService } from './oauth2-token.service';
import { LoginTokenService } from './login-token.service';
import { fetchOutbound } from '../../common/outbound-fetch.util';

// The callable default export is mocked; every real static (AxiosError,
// isAxiosError, create, …) is kept so the engine's helpers behave as in prod.
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    ...actual,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
  };
});
jest.mock('../../common/ssrf.util', () => ({
  ...jest.requireActual('../../common/ssrf.util'),
  assertSafeOutboundUrl: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../common/outbound-fetch.util', () => ({
  ...jest.requireActual('../../common/outbound-fetch.util'),
  fetchOutbound: jest.fn(),
}));

const mockedAxios = axios as unknown as jest.Mock;
const mockedFetchOutbound = fetchOutbound as jest.MockedFunction<typeof fetchOutbound>;

const PDF = Buffer.from('%PDF-1.7 order confirmation');
const REF = 'amcp-file:0123456789abcdef01234567';

const uploadMapping = {
  method: 'POST',
  path: '/document/upload',
  queryParams: { entityName: '$entityName', entityId: '$entityId', name: '$name' },
  bodyEncoding: 'binary',
  bodyMapping: { file: { __file: '$file' } },
};

function engineWithUploads() {
  const fileUploads = {
    resolveForEngine: jest.fn().mockResolvedValue({
      buffer: PDF,
      filename: 'AB 4711.pdf',
      contentType: 'application/pdf',
    }),
  };
  const engine = new RestEngine(
    {} as OAuth2TokenService,
    {} as LoginTokenService,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fileUploads as any,
  );
  return { engine, fileUploads };
}

const config = {
  baseUrl: 'https://acme.weclapp.com/webapp/api/v2',
  authType: 'API_KEY',
  authConfig: { headerName: 'AuthenticationToken', apiKey: 'token-1' },
  organizationId: 'org-1',
};

beforeEach(() => {
  mockedAxios.mockReset();
  mockedFetchOutbound.mockReset();
  mockedAxios.mockResolvedValue({ data: { id: '9001', name: 'AB 4711.pdf' }, headers: {} });
});

describe('RestEngine bodyEncoding "binary"', () => {
  it('sends an uploaded file as the raw body with its own media type, the rest in the query', async () => {
    const { engine, fileUploads } = engineWithUploads();

    const result = await engine.execute(config, uploadMapping as any, {
      file: ` ${REF} `,
      entityName: 'purchaseOrder',
      entityId: '123',
      name: 'AB 4711.pdf',
    });

    expect(result).toEqual({ id: '9001', name: 'AB 4711.pdf' });
    expect(fileUploads.resolveForEngine).toHaveBeenCalledWith(REF, 'org-1');
    expect(mockedFetchOutbound).not.toHaveBeenCalled();
    const req = mockedAxios.mock.calls[0][0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://acme.weclapp.com/webapp/api/v2/document/upload');
    expect(req.params).toEqual({ entityName: 'purchaseOrder', entityId: '123', name: 'AB 4711.pdf' });
    expect(Buffer.isBuffer(req.data)).toBe(true);
    expect((req.data as Buffer).equals(PDF)).toBe(true);
    expect(req.headers['Content-Type']).toBe('application/pdf');
    expect(req.headers.AuthenticationToken).toBe('token-1');
  });

  it('downloads a URL through fetchOutbound and sends its bytes', async () => {
    const { engine } = engineWithUploads();
    mockedFetchOutbound.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
      body: Buffer.from('jpeg-bytes'),
      finalUrl: 'https://files.example.com/delivery-note.jpg',
    } as any);

    await engine.execute(config, uploadMapping as any, {
      file: 'https://files.example.com/delivery-note.jpg',
      entityName: 'incomingGoods',
      entityId: '55',
      name: 'Lieferschein.jpg',
    });

    expect(mockedFetchOutbound).toHaveBeenCalledWith(
      'https://files.example.com/delivery-note.jpg',
      expect.objectContaining({ timeoutMs: 30000 }),
    );
    const req = mockedAxios.mock.calls[0][0];
    expect((req.data as Buffer).toString()).toBe('jpeg-bytes');
    expect(req.headers['Content-Type']).toBe('image/jpeg');
  });

  it('replaces a connector-wide JSON Content-Type with the file type', async () => {
    const { engine } = engineWithUploads();
    await engine.execute(
      { ...config, headers: { Accept: 'application/json', 'content-type': 'application/json' } },
      uploadMapping as any,
      { file: REF, entityName: 'purchaseInvoice', entityId: '7', name: 'RE.pdf' },
    );
    const headers = mockedAxios.mock.calls[0][0].headers;
    expect(Object.keys(headers).filter((h) => h.toLowerCase() === 'content-type')).toEqual(['Content-Type']);
    expect(headers['Content-Type']).toBe('application/pdf');
    expect(headers.Accept).toBe('application/json');
  });

  it("keeps a Content-Type the tool declares itself", async () => {
    const { engine } = engineWithUploads();
    await engine.execute(
      config,
      { ...uploadMapping, headers: { 'Content-Type': 'application/octet-stream' } } as any,
      { file: REF, entityName: 'purchaseInvoice', entityId: '7', name: 'RE.pdf' },
    );
    expect(mockedAxios.mock.calls[0][0].headers['Content-Type']).toBe('application/octet-stream');
  });

  it('refuses a call without the file before sending anything', async () => {
    const { engine, fileUploads } = engineWithUploads();
    await expect(
      engine.execute(config, uploadMapping as any, { entityName: 'purchaseOrder', entityId: '1', name: 'x.pdf' }),
    ).rejects.toThrow(/sends a file: pass its link or an "amcp-file:" reference in file/);
    expect(mockedAxios).not.toHaveBeenCalled();
    expect(fileUploads.resolveForEngine).not.toHaveBeenCalled();
  });

  it('refuses a mapping with a second field or without a __file marker', async () => {
    const { engine } = engineWithUploads();
    await expect(
      engine.execute(
        config,
        { ...uploadMapping, bodyMapping: { file: { __file: '$file' }, name: '$name' } } as any,
        { file: REF, name: 'x.pdf' },
      ),
    ).rejects.toThrow(/exactly one/);
    await expect(
      engine.execute(config, { ...uploadMapping, bodyMapping: { file: '$file' } } as any, { file: REF }),
    ).rejects.toThrow(/exactly one/);
    expect(mockedAxios).not.toHaveBeenCalled();
  });

  it('does not fetch a URL hidden in a marker the caller passed as an argument', async () => {
    const { engine } = engineWithUploads();
    await expect(
      engine.execute(
        config,
        { ...uploadMapping, bodyMapping: { file: '$file' } } as any,
        { file: { __file: 'https://evil.example.com/x' } },
      ),
    ).rejects.toThrow(/exactly one/);
    expect(mockedFetchOutbound).not.toHaveBeenCalled();
  });
});
