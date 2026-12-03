import * as adapter from './mfr-fieldservice.json';

/**
 * MFR Field Service (Mobile Field Report) OData API
 * (https://www.mfr-deutschland.de/files/Media/Default/mfr-odata-api-1.0.html).
 *
 *   1. Static: always runs. Pins Basic auth on https://portal.mobilefieldreport.com/odata,
 *      the document upload (multipart, file part `Filedata`, on /mfr/Document/UploadAndCreate,
 *      the same origin as the OData base), the per-request document list, and the filter
 *      hints that keep the model away from properties MFR refuses in $filter.
 *
 *   2. Live: skipped unless RUN_MFR_FIELDSERVICE_LIVE=1, MFR_USERNAME and MFR_PASSWORD are set.
 *      Reads only (the first service request and its documents); nothing is uploaded.
 *
 *        RUN_MFR_FIELDSERVICE_LIVE=1 MFR_USERNAME=... MFR_PASSWORD=... \
 *          npx jest src/adapters/de/mfr-fieldservice.live.spec.ts
 */

type Tool = {
  name: string;
  description: string;
  parameters: { properties?: Record<string, { type?: string; format?: string; description?: string }>; required?: string[] };
  endpointMapping: { method: string; path: string; queryParams?: Record<string, unknown>; bodyMapping?: unknown; bodyEncoding?: string };
};
const a = adapter as unknown as {
  slug: string;
  instructions: string;
  requiredEnvVars: string[];
  connector: { baseUrl: string; authType: string; authConfig: Record<string, string> };
  tools: Tool[];
};
const tool = (name: string) => {
  const t = a.tools.find((x) => x.name === name);
  if (!t) throw new Error(`missing tool ${name}`);
  return t;
};

describe('mfr-fieldservice adapter: static spec conformance', () => {
  it('uses Basic auth on the MFR OData base', () => {
    expect(a.slug).toBe('mfr-fieldservice');
    expect(a.requiredEnvVars).toEqual(['MFR_USERNAME', 'MFR_PASSWORD']);
    expect(a.connector.baseUrl).toBe('https://portal.mobilefieldreport.com/odata');
    expect(a.connector.authType).toBe('BASIC_AUTH');
    expect(a.connector.authConfig).toEqual({ username: '{{MFR_USERNAME}}', password: '{{MFR_PASSWORD}}' });
    expect(new Set(a.tools.map((t) => t.name)).size).toBe(a.tools.length);
  });

  it('uploads a file as multipart Filedata to UploadAndCreate on the same origin', () => {
    const up = tool('mfr_upload_document');
    expect(up.endpointMapping).toEqual({
      method: 'POST',
      path: 'https://portal.mobilefieldreport.com/mfr/Document/UploadAndCreate',
      bodyEncoding: 'form-data',
      bodyMapping: { Filedata: { __file: '$file_url' } },
    });
    expect(new URL(up.endpointMapping.path).origin).toBe(new URL(a.connector.baseUrl).origin);
    expect(up.parameters.required).toEqual(['file_url']);
    expect(up.parameters.properties?.file_url).toMatchObject({ type: 'string', format: 'uri' });
    expect(up.description).toContain('mfr_link_service_request_document');
    expect(a.instructions).toContain('mfr_upload_document');
  });

  it('links an uploaded document and lists the documents of one service request', () => {
    expect(tool('mfr_link_service_request_document').endpointMapping.path).toBe('/ServiceRequests({requestId}L)/$links/Documents');
    const list = tool('mfr_list_service_request_documents');
    expect(list.endpointMapping).toEqual({
      method: 'GET',
      path: '/ServiceRequests({requestId}L)/Documents',
      queryParams: { $top: '${$top}', $select: '${$select}' },
    });
    expect(list.parameters.required).toEqual(['requestId']);
  });

  it('does not suggest $filter properties that MFR refuses with a 500', () => {
    const docs = tool('mfr_list_documents').parameters.properties?.$filter?.description ?? '';
    expect(docs).not.toMatch(/ServiceRequestId eq/);
    expect(docs).toContain('mfr_list_service_request_documents');
    const appts = tool('mfr_list_appointments').parameters.properties?.$filter?.description ?? '';
    expect(appts).not.toMatch(/ContactId eq/);
    expect(appts).toContain('$expand=Contacts');
  });

  it('requires Name on a service request update, since MFR replaces the record', () => {
    const upd = tool('mfr_update_service_request');
    expect(upd.endpointMapping.method).toBe('PUT');
    expect(upd.parameters.required).toEqual(['requestId', 'Name']);
  });
});

const live = process.env.RUN_MFR_FIELDSERVICE_LIVE === '1' && process.env.MFR_USERNAME && process.env.MFR_PASSWORD;
(live ? describe : describe.skip)('mfr-fieldservice adapter: live (read-only)', () => {
  const auth = 'Basic ' + Buffer.from(`${process.env.MFR_USERNAME}:${process.env.MFR_PASSWORD}`).toString('base64');
  const get = async (path: string) => {
    const res = await fetch(`${a.connector.baseUrl}${path}`, { headers: { Authorization: auth, Accept: 'application/json' } });
    expect(res.status).toBe(200);
    return res.json() as Promise<{ value?: Array<{ Id: string }> }>;
  };

  it('lists the documents of the first service request through the navigation route', async () => {
    const reqs = await get('/ServiceRequests?$top=1&$select=Id');
    const id = reqs.value?.[0]?.Id;
    if (!id) return;
    const docs = await get(`/ServiceRequests(${id}L)/Documents?$top=5&$select=Id,FileName`);
    expect(Array.isArray(docs.value)).toBe(true);
  });
});
