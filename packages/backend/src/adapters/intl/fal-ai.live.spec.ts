import axios from 'axios';
import * as adapter from './fal-ai.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';
import { deriveToolAnnotations } from '../../mcp-server/tool-annotations';
import { applySchemaDefaults } from '../../common/schema-defaults.util';
import { interpolateConnectorConfig, interpolateDeep } from '../../common/env-interpolation.util';
import { getAdapter, listAdapters } from '../catalog';

/**
 * fal.ai queue API (https://queue.fal.run), synchronous runs (https://fal.run)
 * and the Platform API (https://api.fal.ai/v1), with `Authorization: Key ...`.
 *
 * Static checks always run: the auth header, generic submit, status, result
 * and cancel on the documented queue paths (cancel is a PUT and installed
 * switched off), the caller's input object sent as the whole JSON body, the
 * model search, pricing and cost estimate on api.fal.ai, and the convenience
 * tools on the model paths of the flux schnell, Recraft V3, Ideogram V3
 * transparent, BiRefNet v2 and ESRGAN endpoints.
 *
 * Live checks run only with RUN_FAL_AI_LIVE=1. Without a key they confirm the
 * model search answers and a wrong key is refused with 401 on pricing and on
 * the queue. With FAL_KEY they read the price of one model (free). A paid
 * model run needs a second opt-in, RUN_FAL_AI_PAID=1, and uses the cheapest
 * text-to-image endpoint with one small image.
 *
 *   RUN_FAL_AI_LIVE=1 FAL_KEY=... npx jest src/adapters/intl/fal-ai.live.spec.ts
 */

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const mocked = jest.fn();
  return {
    __esModule: true,
    default: Object.assign(mocked, actual.default, { __actual: actual.default }),
    AxiosError: actual.AxiosError,
    AxiosHeaders: actual.AxiosHeaders,
  };
});
const mockedAxios = axios as unknown as jest.Mock & { __actual: typeof axios };

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: {
    properties?: Record<string, { description?: string; pattern?: string; enum?: unknown[]; minimum?: number; maximum?: number }>;
    required?: string[];
  };
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    headers?: Record<string, string>;
    timeoutMs?: number;
  };
  annotations?: Record<string, unknown>;
};
const a = adapter as unknown as {
  slug: string;
  region: string;
  category: string;
  icon: string;
  instructions: string;
  requiredEnvVars: string[];
  optionalEnvVars?: string[];
  envVarMeta: Record<string, { pattern?: string; kind?: string; secret?: boolean }>;
  verifyHints: Record<string, unknown>;
  probe: { tool: string; params?: Record<string, unknown> };
  connector: {
    type: string;
    baseUrl: string;
    authType: string;
    authConfig: Record<string, unknown>;
    headers?: Record<string, string>;
    healthcheckPath?: string;
  };
  tools: Tool[];
};
const tool = (name: string) => {
  const found = a.tools.find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};
const annotationsOf = (entry: Tool) =>
  deriveToolAnnotations({ name: entry.name, connectorType: 'REST', endpointMapping: entry.endpointMapping, annotations: entry.annotations });
const used = (entry: Tool) => {
  const m = entry.endpointMapping;
  const out = new Set<string>();
  for (const [, p] of m.path.matchAll(/(?<!\{)\{(\w+)\}(?!\})/g)) out.add(p);
  const walk = (v: unknown) => {
    if (typeof v === 'string') {
      if (/^\$\w+$/.test(v)) out.add(v.slice(1));
      for (const [, p] of v.matchAll(/\$\{(\w+)\}/g)) out.add(p);
    } else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(walk);
  };
  walk(m.queryParams ?? {});
  walk(m.bodyMapping ?? {});
  walk(m.headers ?? {});
  return out;
};

const QUEUE = 'https://queue.fal.run';
const SYNC = 'https://fal.run';
const PLATFORM = 'https://api.fal.ai/v1';
// Built at runtime so no literal looks like a real credential.
const FAKE_KEY = ['0'.repeat(8), 'test', 'a'.repeat(12)].join('-') + ':' + 'b'.repeat(32);
const ENV: Record<string, string> = { FAL_KEY: FAKE_KEY };
const REQUEST_ID = '764cabcf-b745-4b3e-ae38-1200304cf45b';

const call = (name: string, params: Record<string, unknown>) => {
  const { config: cfg, endpointMapping } = interpolateConnectorConfig(
    { baseUrl: a.connector.baseUrl, headers: a.connector.headers },
    tool(name).endpointMapping,
    ENV,
  );
  return new RestEngine({} as OAuth2TokenService, {} as LoginTokenService).execute(
    {
      baseUrl: cfg.baseUrl,
      authType: a.connector.authType,
      authConfig: interpolateDeep(a.connector.authConfig, ENV),
      headers: cfg.headers,
    } as never,
    endpointMapping as never,
    { ...applySchemaDefaults(tool(name).parameters as never, params), ...ENV },
  );
};
const sent = () => mockedAxios.mock.calls.at(-1)![0];
const body = () => {
  const data = sent().data;
  return typeof data === 'string' ? JSON.parse(data) : data;
};
const ok = (data: unknown = {}) => mockedAxios.mockResolvedValueOnce({ status: 200, data, headers: {} });

// Method and path of every tool, as in the fal.ai queue and Platform API docs
// and each model's own OpenAPI schema.
const ROUTES: Record<string, [string, string]> = {
  fal_ai_search_models: ['GET', `${PLATFORM}/models`],
  fal_ai_get_model: ['GET', `${PLATFORM}/models`],
  fal_ai_get_model_pricing: ['GET', `${PLATFORM}/models/pricing`],
  fal_ai_estimate_cost: ['POST', `${PLATFORM}/models/pricing/estimate`],
  fal_ai_submit_request: ['POST', '/{model_id}'],
  fal_ai_run_model: ['POST', `${SYNC}/{model_id}`],
  fal_ai_get_request_status: ['GET', '/{app_id}/requests/{request_id}/status'],
  fal_ai_get_request_result: ['GET', '/{app_id}/requests/{request_id}'],
  fal_ai_cancel_request: ['PUT', '/{app_id}/requests/{request_id}/cancel'],
  fal_ai_flux_schnell_text_to_image: ['POST', '/fal-ai/flux/schnell'],
  fal_ai_recraft_v3_text_to_image: ['POST', '/fal-ai/recraft/v3/text-to-image'],
  fal_ai_ideogram_v3_generate_transparent: ['POST', '/fal-ai/ideogram/v3/generate-transparent'],
  fal_ai_birefnet_remove_background: ['POST', '/fal-ai/birefnet/v2'],
  fal_ai_esrgan_upscale_image: ['POST', '/fal-ai/esrgan'],
};

describe('fal-ai adapter: static contract', () => {
  beforeEach(() => mockedAxios.mockReset());

  it('sends the key as Authorization: Key on the queue host', () => {
    expect(a.slug).toBe('fal-ai');
    expect(a.region).toBe('intl');
    // Same category as the other model-hosting adapters.
    expect(a.category).toBe(getAdapter('replicate')!.category);
    expect(a.category).toBe('data');
    expect(a.icon).toBe('fal-ai');
    expect(a.connector.type).toBe('REST');
    expect(a.connector.baseUrl).toBe(QUEUE);
    expect(a.connector.authType).toBe('API_KEY');
    expect(a.connector.authConfig).toEqual({ headerName: 'Authorization', apiKey: 'Key {{FAL_KEY}}' });
    expect(a.requiredEnvVars).toEqual(['FAL_KEY']);
    expect(a.envVarMeta.FAL_KEY).toMatchObject({ kind: 'credential', secret: true });
    const key = new RegExp(a.envVarMeta.FAL_KEY.pattern!);
    expect(key.test(FAKE_KEY)).toBe(true);
    expect(key.test(`Key ${FAKE_KEY}`)).toBe(false);
    expect(key.test('short')).toBe(false);
  });

  it('probes the free pricing endpoint and explains 401, 403, 404 and 429', () => {
    expect(a.probe).toEqual({ tool: 'fal_ai_get_model_pricing', params: { endpoint_id: 'fal-ai/flux/schnell' } });
    for (const key of ['401', '403', '404', '429']) expect(a.verifyHints[key]).toBeTruthy();
  });

  it('maps every tool to a documented path, marks reads read-only and installs cancel switched off', () => {
    expect(a.tools.map((entry) => entry.name).sort()).toEqual(Object.keys(ROUTES).sort());
    for (const entry of a.tools) {
      const [method, path] = ROUTES[entry.name];
      expect([entry.name, entry.endpointMapping.method, entry.endpointMapping.path]).toEqual([entry.name, method, path]);
      if (method === 'GET') expect(annotationsOf(entry).readOnlyHint).toBe(true);
    }
    // The cost estimate is a POST that computes a price and changes nothing.
    expect(annotationsOf(tool('fal_ai_estimate_cost')).readOnlyHint).toBe(true);
    // Model runs are billed: never read-only.
    for (const name of ['fal_ai_submit_request', 'fal_ai_run_model', 'fal_ai_flux_schnell_text_to_image']) {
      expect(annotationsOf(tool(name)).readOnlyHint).not.toBe(true);
    }
    expect(a.tools.filter((entry) => entry.enabled === false).map((entry) => entry.name)).toEqual(['fal_ai_cancel_request']);
  });

  it('covers every known model path with a convenience tool', () => {
    const known: [string, string][] = [
      ['POST', '/fal-ai/recraft/v3/text-to-image'],
      ['POST', '/fal-ai/birefnet/v2'],
      ['POST', '/fal-ai/esrgan'],
      ['POST', '/fal-ai/ideogram/v3/generate-transparent'],
    ];
    const mapped = a.tools.map((entry) => `${entry.endpointMapping.method} ${entry.endpointMapping.path}`);
    for (const [method, path] of known) expect(mapped).toContain(`${method} ${path}`);
  });

  it('prefixes every tool, shares no tool name with another adapter, and declares every argument it reads', () => {
    const mine = new Set(a.tools.map((entry) => entry.name));
    expect(mine.size).toBe(a.tools.length);
    for (const name of mine) expect(name).toMatch(/^fal_ai_[a-z0-9_]+$/);
    for (const meta of listAdapters()) {
      if (meta.slug === a.slug) continue;
      for (const other of getAdapter(meta.slug)!.tools) expect(mine.has(other.name)).toBe(false);
    }
    for (const entry of a.tools) {
      const declared = new Set(Object.keys(entry.parameters.properties ?? {}));
      for (const arg of used(entry)) expect(declared.has(arg)).toBe(true);
      for (const req of entry.parameters.required ?? []) expect(declared.has(req)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(40);
    }
  });

  it('names every tool in the instructions', () => {
    for (const entry of a.tools) expect(a.instructions).toContain(entry.name);
    expect(a.instructions).not.toMatch(/—/);
    expect(a.instructions.length).toBeGreaterThanOrEqual(800);
  });

  it('submits any model with the input object as the whole JSON body', async () => {
    ok({ request_id: REQUEST_ID, status: 'IN_QUEUE' });
    const input = { prompt: 'a red bicycle', image_size: 'square', num_images: 1, loras: [{ path: 'x', scale: 0.5 }] };
    await call('fal_ai_submit_request', { model_id: 'fal-ai/flux/dev', input });
    const req = sent();
    expect(req.url).toBe(`${QUEUE}/fal-ai/flux/dev`);
    expect(String(req.method).toUpperCase()).toBe('POST');
    expect(req.headers.Authorization).toBe(`Key ${FAKE_KEY}`);
    expect(body()).toEqual(input);
  });

  it('runs a model synchronously on fal.run with the long timeout', async () => {
    ok({ images: [] });
    await call('fal_ai_run_model', { model_id: 'fal-ai/flux/schnell', input: { prompt: 'x' } });
    const req = sent();
    expect(req.url).toBe(`${SYNC}/fal-ai/flux/schnell`);
    expect(req.headers.Authorization).toBe(`Key ${FAKE_KEY}`);
    expect(body()).toEqual({ prompt: 'x' });
    expect(tool('fal_ai_run_model').endpointMapping.timeoutMs).toBe(180000);
    expect(req.timeout).toBe(180000);
  });

  it('reads status with logs, the result, and cancels with a PUT on the app path', async () => {
    ok({ status: 'COMPLETED' });
    await call('fal_ai_get_request_status', { app_id: 'fal-ai/flux', request_id: REQUEST_ID, logs: '1' });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/flux/requests/${REQUEST_ID}/status`);
    expect(sent().params).toEqual({ logs: '1' });

    ok({ images: [] });
    await call('fal_ai_get_request_result', { app_id: 'fal-ai/flux', request_id: REQUEST_ID });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/flux/requests/${REQUEST_ID}`);

    ok({ status: 'CANCELLATION_REQUESTED' });
    await call('fal_ai_cancel_request', { app_id: 'fal-ai/flux', request_id: REQUEST_ID });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/flux/requests/${REQUEST_ID}/cancel`);
    expect(String(sent().method).toUpperCase()).toBe('PUT');
  });

  it('searches models, reads one model schema and prices on api.fal.ai', async () => {
    ok({ models: [] });
    await call('fal_ai_search_models', { q: 'upscale' });
    expect(sent().url).toBe(`${PLATFORM}/models`);
    expect(sent().params).toEqual({ q: 'upscale', limit: 10 });
    expect(sent().headers.Authorization).toBe(`Key ${FAKE_KEY}`);

    ok({ models: [] });
    await call('fal_ai_get_model', { endpoint_id: 'fal-ai/esrgan' });
    expect(sent().params).toEqual({ endpoint_id: 'fal-ai/esrgan', expand: 'openapi-3.0' });

    ok({ prices: [] });
    await call('fal_ai_get_model_pricing', { endpoint_id: 'fal-ai/flux/schnell' });
    expect(sent().url).toBe(`${PLATFORM}/models/pricing`);
    expect(sent().params).toEqual({ endpoint_id: 'fal-ai/flux/schnell' });
  });

  it('estimates the cost of planned runs', async () => {
    ok({ total_cost: 0.003 });
    const items = [{ endpoint_id: 'fal-ai/flux/schnell', unit_quantity: 1 }];
    await call('fal_ai_estimate_cost', { items });
    expect(sent().url).toBe(`${PLATFORM}/models/pricing/estimate`);
    expect(String(sent().method).toUpperCase()).toBe('POST');
    expect(body()).toEqual({ items });
  });

  it('sends only the given fields to the convenience model tools', async () => {
    ok({ request_id: REQUEST_ID });
    await call('fal_ai_recraft_v3_text_to_image', { prompt: 'a logo', style: 'vector_illustration' });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/recraft/v3/text-to-image`);
    expect(body()).toEqual({ prompt: 'a logo', style: 'vector_illustration' });

    ok({ request_id: REQUEST_ID });
    await call('fal_ai_esrgan_upscale_image', { image_url: 'https://example.com/a.png', scale: 2 });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/esrgan`);
    expect(body()).toEqual({ image_url: 'https://example.com/a.png', scale: 2 });

    ok({ request_id: REQUEST_ID });
    await call('fal_ai_birefnet_remove_background', { image_url: 'https://example.com/a.png' });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/birefnet/v2`);
    expect(body()).toEqual({ image_url: 'https://example.com/a.png' });

    ok({ request_id: REQUEST_ID });
    await call('fal_ai_ideogram_v3_generate_transparent', { prompt: 'a sticker', rendering_speed: 'TURBO' });
    expect(sent().url).toBe(`${QUEUE}/fal-ai/ideogram/v3/generate-transparent`);
    expect(body()).toEqual({ prompt: 'a sticker', rendering_speed: 'TURBO' });
  });

  it('keeps model ids, request ids, styles and image URLs to their documented shapes', () => {
    const modelId = new RegExp(tool('fal_ai_submit_request').parameters.properties!.model_id.pattern!);
    for (const good of ['fal-ai/flux/dev', 'fal-ai/esrgan', 'owner/app/sub/path']) expect(modelId.test(good)).toBe(true);
    for (const bad of ['flux', 'https://fal.run/fal-ai/flux', 'fal-ai/../x y', '/fal-ai/flux']) expect(modelId.test(bad)).toBe(false);
    const requestId = new RegExp(tool('fal_ai_get_request_status').parameters.properties!.request_id.pattern!);
    expect(requestId.test(REQUEST_ID)).toBe(true);
    expect(requestId.test('../status')).toBe(false);
    const style = new RegExp(tool('fal_ai_recraft_v3_text_to_image').parameters.properties!.style.pattern!);
    for (const good of ['any', 'realistic_image', 'digital_illustration/pixel_art', 'icon/broken_line']) expect(style.test(good)).toBe(true);
    for (const bad of ['photo', 'realistic_image/']) expect(style.test(bad)).toBe(false);
    const imageUrl = new RegExp(tool('fal_ai_esrgan_upscale_image').parameters.properties!.image_url.pattern!);
    expect(imageUrl.test('https://v3.fal.media/files/x.png')).toBe(true);
    expect(imageUrl.test('data:image/png;base64,AAAA')).toBe(true);
    expect(imageUrl.test('http://example.com/a.png')).toBe(false);
  });
});

// Opt-in: RUN_FAL_AI_LIVE=1. The refusal checks need no account; the pricing
// read needs FAL_KEY and is free. RUN_FAL_AI_PAID=1 also runs one cheap image.
const live = process.env.RUN_FAL_AI_LIVE === '1';
const paid = process.env.RUN_FAL_AI_PAID === '1';
const liveFetch = mockedAxios.__actual;
(live ? describe : describe.skip)('fal.ai: live', () => {
  const wrong = { Authorization: 'Key not-a-real-fal-key:0000000000000000', Accept: 'application/json' };

  it('searches models without a key', async () => {
    const response = await liveFetch.get(`${PLATFORM}/models`, { params: { q: 'flux', limit: 1 }, validateStatus: () => true });
    expect(response.status).toBe(200);
    expect(Array.isArray(response.data.models)).toBe(true);
  });

  it('refuses a wrong key on pricing and on the queue', async () => {
    const pricing = await liveFetch.get(`${PLATFORM}/models/pricing`, {
      params: { endpoint_id: 'fal-ai/flux/schnell' },
      headers: wrong,
      validateStatus: () => true,
    });
    expect(pricing.status).toBe(401);
    const status = await liveFetch.get(`${QUEUE}/fal-ai/flux/requests/${REQUEST_ID}/status`, { headers: wrong, validateStatus: () => true });
    expect(status.status).toBe(401);
  });

  it('reads the price of one model with FAL_KEY', async () => {
    const key = process.env.FAL_KEY;
    if (!key) throw new Error('Set FAL_KEY for the live check');
    const response = await liveFetch.get(`${PLATFORM}/models/pricing`, {
      params: { endpoint_id: 'fal-ai/flux/schnell' },
      headers: { Authorization: `Key ${key}`, Accept: 'application/json' },
      validateStatus: () => true,
    });
    expect(response.status).toBe(200);
  });

  (paid ? it : it.skip)('submits one small flux schnell image and reads its status (billed)', async () => {
    const key = process.env.FAL_KEY;
    if (!key) throw new Error('Set FAL_KEY for the paid live check');
    const headers = { Authorization: `Key ${key}`, Accept: 'application/json', 'Content-Type': 'application/json' };
    const submit = await liveFetch.post(
      `${QUEUE}/fal-ai/flux/schnell`,
      { prompt: 'a small red square on white', image_size: 'square', num_images: 1, num_inference_steps: 1 },
      { headers, validateStatus: () => true },
    );
    expect(submit.status).toBe(200);
    expect(typeof submit.data.request_id).toBe('string');
    const status = await liveFetch.get(`${QUEUE}/fal-ai/flux/requests/${submit.data.request_id}/status`, { headers, validateStatus: () => true });
    expect([200, 202]).toContain(status.status);
  });
});
