import * as adapter from './etsy.json';
import axios, { AxiosError } from 'axios';
import FormData from 'form-data';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { fetchOutbound } from '../../common/outbound-fetch.util';

jest.mock('../../common/outbound-fetch.util', () => ({
  ...jest.requireActual('../../common/outbound-fetch.util'),
  fetchOutbound: jest.fn(),
}));
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { __esModule: true, default: jest.fn(), AxiosError: actual.AxiosError };
});
const mockedAxios = axios as jest.MockedFunction<typeof axios>;
const mockedFetchOutbound = fetchOutbound as jest.MockedFunction<typeof fetchOutbound>;
void AxiosError;

type Tool = {
  name: string;
  parameters: { required?: string[]; properties: Record<string, unknown> };
  endpointMapping: Record<string, any>;
};
const tools = (adapter as unknown as { tools: Tool[] }).tools;
const tool = (name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

/**
 * The listing and order tools that write. Request shapes follow Etsy's
 * OpenAPI spec and, where it is ambiguous, what already works in production:
 * tools customers built themselves create drafts with form-urlencoded bodies
 * and tags as one comma-separated string (54 + 35 + 23 successful calls in
 * the week before these were added).
 */
describe('etsy adapter: write tools', () => {
  const engine = new RestEngine(
    { getAccessToken: jest.fn(), refreshToken: jest.fn() } as any,
    { getToken: jest.fn(), forceRelogin: jest.fn() } as any,
  );
  const config = {
    baseUrl: 'https://openapi.etsy.com/v3/application',
    authType: 'BEARER_TOKEN' as const,
    authConfig: { token: 'etsy-token' },
  };
  const run = (name: string, params: Record<string, unknown>) =>
    engine.execute(config, tool(name).endpointMapping as any, params);
  const sent = () => mockedAxios.mock.calls[0][0] as any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.mockResolvedValue({ data: { ok: true } });
  });

  it('creates a draft with a form-urlencoded body and only the fields given', async () => {
    await run('etsy_create_listing_draft', {
      shop_id: 123,
      title: 'Blue ceramic mug',
      description: 'Handmade.',
      price: 24.5,
      quantity: 3,
      who_made: 'i_did',
      when_made: 'made_to_order',
      is_supply: false,
      taxonomy_id: 1049,
      tags: 'mug,ceramic,blue',
      shipping_profile_id: 77,
      readiness_state_id: 88,
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings');
    expect(sent().headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    const body = new URLSearchParams(sent().data);
    expect(body.get('tags')).toBe('mug,ceramic,blue');
    expect(body.get('price')).toBe('24.5');
    expect(body.get('is_supply')).toBe('false');
    expect(body.get('readiness_state_id')).toBe('88');
    expect(body.has('return_policy_id')).toBe(false);
    expect(body.has('shop_id')).toBe(false);
  });

  it('declares what Etsy requires to create a listing', () => {
    expect(tool('etsy_create_listing_draft').parameters.required).toEqual(
      expect.arrayContaining(['shop_id', 'title', 'description', 'price', 'quantity', 'who_made', 'when_made', 'taxonomy_id']),
    );
  });

  it('edits a listing with PATCH and sends nothing it was not given', async () => {
    await run('etsy_edit_listing', { shop_id: 123, listing_id: 456, state: 'active' });
    expect(sent().method).toBe('PATCH');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456');
    expect(sent().data).toBe('state=active');
  });

  it('replaces the inventory with a JSON body', async () => {
    const products = [{ sku: 'MUG-01', property_values: [], offerings: [{ price: 24.5, quantity: 10, is_enabled: true }] }];
    await run('etsy_set_listing_inventory', { listing_id: 456, products });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/listings/456/inventory');
    expect(sent().data).toEqual({ products });
  });

  it('uploads a photo as a multipart file fetched from the given URL', async () => {
    mockedFetchOutbound.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
      body: Buffer.from('jpeg-bytes'),
      finalUrl: 'https://cdn.example.com/mug.jpg',
    } as any);
    const append = jest.spyOn(FormData.prototype, 'append');
    await run('etsy_add_listing_image', {
      shop_id: 123,
      listing_id: 456,
      image_url: 'https://cdn.example.com/mug.jpg',
      rank: 1,
    });
    expect(mockedFetchOutbound).toHaveBeenCalledWith('https://cdn.example.com/mug.jpg', expect.any(Object));
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/images');
    expect(append).toHaveBeenCalledWith('image', expect.any(Buffer), expect.objectContaining({ filename: 'mug.jpg' }));
    expect(append).toHaveBeenCalledWith('rank', '1');
    append.mockRestore();
  });

  it('adds tracking to an order with a JSON body', async () => {
    await run('etsy_add_order_tracking', {
      shop_id: 123,
      receipt_id: 999,
      tracking_code: '00340434',
      carrier_name: 'dhl',
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/receipts/999/tracking');
    expect(sent().data).toEqual({ tracking_code: '00340434', carrier_name: 'dhl' });
  });

  it('encodes path ids on every new tool, so an id cannot reach another route', () => {
    const added = [
      'etsy_list_taxonomy_properties', 'etsy_list_shipping_profiles', 'etsy_list_processing_profiles',
      'etsy_list_return_policies', 'etsy_list_shop_sections', 'etsy_read_listing_inventory',
      'etsy_create_listing_draft', 'etsy_edit_listing', 'etsy_set_listing_inventory',
      'etsy_add_listing_image', 'etsy_add_order_tracking',
    ];
    for (const name of added) expect(tool(name).endpointMapping.encodePathParams).toBe(true);
  });

  /**
   * Customers already have tools of their own named etsy_update_listing and
   * etsy_create_draft_listing on Etsy connectors. A catalog tool with the same
   * name would be matched to theirs by the catalog update and overwrite it.
   */
  it("states Etsy's 140-character title limit, so the model does not send longer titles", () => {
    for (const name of ['etsy_create_listing_draft', 'etsy_edit_listing']) {
      const title = tool(name).parameters.properties.title as { maxLength?: number; description?: string };
      expect(title.maxLength).toBe(140);
      expect(title.description).toContain('at most 140 characters');
    }
  });

  it('sets a listing property with a JSON body of value ids and values', async () => {
    await run('etsy_set_listing_property', {
      shop_id: 123,
      listing_id: 456,
      property_id: 200,
      value_ids: [1213],
      values: ['Beige'],
    });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/properties/200');
    expect(sent().data).toEqual({ value_ids: [1213], values: ['Beige'] });
  });

  it('adds a translation with POST and replaces one with PUT, form-urlencoded', async () => {
    await run('etsy_add_listing_translation', {
      shop_id: 123,
      listing_id: 456,
      language: 'de',
      title: 'Blaue Keramiktasse',
      description: 'Handgemacht.',
      tags: 'tasse,keramik',
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/translations/de');
    const body = new URLSearchParams(sent().data);
    expect(body.get('title')).toBe('Blaue Keramiktasse');
    expect(body.get('tags')).toBe('tasse,keramik');
    mockedAxios.mockClear();
    await run('etsy_replace_listing_translation', {
      shop_id: 123,
      listing_id: 456,
      language: 'fr',
      title: 'Tasse',
      description: 'Faite main.',
    });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/translations/fr');
  });

  it('assigns variation images with a JSON body', async () => {
    const variation_images = [{ property_id: 200, value_id: 1213, image_id: 789 }];
    await run('etsy_assign_variation_images', { shop_id: 123, listing_id: 456, variation_images });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/variation-images');
    expect(sent().data).toEqual({ variation_images });
  });

  it('uploads a video and a digital file as multipart files fetched from the given URL', async () => {
    for (const [name, params, field] of [
      ['etsy_add_listing_video', { shop_id: 123, listing_id: 456, video_url: 'https://cdn.example.com/mug.mp4', name: 'mug.mp4' }, 'video'],
      ['etsy_upload_listing_file', { shop_id: 123, listing_id: 456, file_url: 'https://cdn.example.com/p.pdf', name: 'p.pdf' }, 'file'],
    ] as const) {
      mockedAxios.mockClear();
      mockedFetchOutbound.mockResolvedValueOnce({
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.from('bytes'),
        finalUrl: Object.values(params)[2] as string,
      } as any);
      const append = jest.spyOn(FormData.prototype, 'append');
      await run(name, params);
      expect(append).toHaveBeenCalledWith(field, expect.any(Buffer), expect.any(Object));
      expect(append).toHaveBeenCalledWith('name', params.name);
      append.mockRestore();
    }
  });

  it('deletes a listing on the listing route, and installs every delete switched off', async () => {
    await run('etsy_delete_listing_permanently', { listing_id: 456 });
    expect(sent().method).toBe('DELETE');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/listings/456');
    const off = (tools as Array<Tool & { enabled?: boolean }>).filter((t) => t.enabled === false).map((t) => t.name);
    expect(off.sort()).toEqual([
      'etsy_delete_listing_image',
      'etsy_delete_listing_permanently',
      'etsy_delete_listing_personalization',
      'etsy_delete_listing_property',
      'etsy_delete_return_policy',
      'etsy_delete_shop_section',
      'etsy_remove_listing_file',
      'etsy_remove_listing_video',
      'etsy_remove_shipping_destination',
      'etsy_remove_shipping_upgrade',
    ]);
    for (const t of tools) {
      if (t.endpointMapping.method === 'DELETE') expect(off).toContain(t.name);
    }
  });

  it('encodes path ids on the attribute, translation and media tools', () => {
    for (const name of [
      'etsy_get_listing_properties', 'etsy_set_listing_property', 'etsy_delete_listing_property',
      'etsy_read_listing_translation', 'etsy_add_listing_translation', 'etsy_replace_listing_translation',
      'etsy_list_listing_images', 'etsy_delete_listing_image', 'etsy_list_listing_variation_images',
      'etsy_assign_variation_images', 'etsy_list_listing_files', 'etsy_upload_listing_file',
      'etsy_list_listing_videos', 'etsy_add_listing_video', 'etsy_delete_listing_permanently',
      'etsy_list_production_partners',
    ]) {
      expect(`${name}:${tool(name).endpointMapping.encodePathParams}`).toBe(`${name}:true`);
    }
  });

  it('states the 20-character tag limit for English listings only, and enforces no length', () => {
    // Etsy refused tags over 20 characters on en-US listings only; listings in
    // other languages kept tags of up to 30 (read-only production check,
    // 14 days to 6 Nov 2026).
    const withTags = tools.filter((t) => 'tags' in t.parameters.properties);
    expect(withTags.map((t) => t.name).sort()).toEqual([
      'etsy_add_listing_translation',
      'etsy_create_listing_draft',
      'etsy_edit_listing',
      'etsy_replace_listing_translation',
    ]);
    for (const t of withTags) {
      const tags = t.parameters.properties.tags as Record<string, unknown>;
      expect(tags.description).toMatch(/In English|On English listings/);
      expect(tags.description).toMatch(/other languages may have longer tags/);
      expect(tags.maxLength).toBeUndefined();
    }
  });

  /**
   * Shop settings, sections and return policies (scope shops_w), asked for by
   * a seller who edits the shop from Claude. Request shapes follow Etsy's
   * OpenAPI spec: updateShop, createShopSection, updateShopSection,
   * createShopReturnPolicy and updateShopReturnPolicy take form-urlencoded
   * bodies.
   */
  it('edits the shop settings with PUT and sends only the fields given', async () => {
    await run('etsy_edit_shop', { shop_id: 123, announcement: 'Back from holiday on 2 January' });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123');
    expect(sent().headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(new URLSearchParams(sent().data).get('announcement')).toBe('Back from holiday on 2 January');
    expect(sent().data).toBe('announcement=Back+from+holiday+on+2+January');
    expect(tool('etsy_edit_shop').parameters.required).toEqual(['shop_id']);
  });

  it('adds and renames a shop section, form-urlencoded', async () => {
    await run('etsy_add_shop_section', { shop_id: 123, title: 'Mugs' });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/sections');
    expect(sent().data).toBe('title=Mugs');
    mockedAxios.mockClear();
    await run('etsy_rename_shop_section', { shop_id: 123, shop_section_id: 9, title: 'Cups' });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/sections/9');
    expect(sent().data).toBe('title=Cups');
  });

  it('adds and edits a return policy with the deadlines Etsy accepts', async () => {
    await run('etsy_add_return_policy', { shop_id: 123, accepts_returns: true, accepts_exchanges: false, return_deadline: 30 });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/policies/return');
    const body = new URLSearchParams(sent().data);
    expect(body.get('accepts_returns')).toBe('true');
    expect(body.get('accepts_exchanges')).toBe('false');
    expect(body.get('return_deadline')).toBe('30');
    mockedAxios.mockClear();
    await run('etsy_edit_return_policy', { shop_id: 123, return_policy_id: 5, accepts_returns: false, accepts_exchanges: false });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/policies/return/5');
    expect(new URLSearchParams(sent().data).has('return_deadline')).toBe(false);
    for (const name of ['etsy_add_return_policy', 'etsy_edit_return_policy']) {
      const deadline = tool(name).parameters.properties.return_deadline as { enum: number[] };
      expect(deadline.enum).toEqual([7, 14, 21, 30, 45, 60, 90]);
    }
  });

  it('deletes sections and return policies on their own routes, with path ids encoded', async () => {
    await run('etsy_delete_shop_section', { shop_id: 123, shop_section_id: 9 });
    expect(sent().method).toBe('DELETE');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/sections/9');
    mockedAxios.mockClear();
    await run('etsy_delete_return_policy', { shop_id: 123, return_policy_id: 5 });
    expect(sent().method).toBe('DELETE');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/policies/return/5');
    for (const name of [
      'etsy_edit_shop', 'etsy_add_shop_section', 'etsy_rename_shop_section', 'etsy_delete_shop_section',
      'etsy_add_return_policy', 'etsy_edit_return_policy', 'etsy_delete_return_policy',
    ]) {
      expect(`${name}:${tool(name).endpointMapping.encodePathParams}`).toBe(`${name}:true`);
    }
  });

  /**
   * Payment account, EU product safety (GPSR), personalization and shipping
   * profiles. Paths, parameters and bodies follow Etsy's OpenAPI file:
   * getShopPaymentAccountLedgerEntries, getShopEconomicOperators,
   * updateListingPersonalization, createShopShippingProfile and the
   * destination and upgrade operations.
   */
  const COMPLIANCE_FIELDS = [
    'production_partner_ids',
    'gpsr_manufacturer_type', 'gpsr_manufacturer_id', 'gpsr_responsible_person_type', 'gpsr_responsible_person_id',
    'gpsr_serial_number', 'gpsr_safety_warnings',
    'ecgt_garan_brand', 'ecgt_garan_model', 'ecgt_garan_years', 'ecgt_garan_guarantee_details',
    'ecgt_other_commercial_guarantee_details', 'ecgt_after_sales_service_info', 'ecgt_software_update_details',
  ];

  it('takes the compliance fields on create and edit, all optional and named as in the Etsy spec', () => {
    for (const name of ['etsy_create_listing_draft', 'etsy_edit_listing']) {
      const t = tool(name);
      for (const field of COMPLIANCE_FIELDS) {
        expect(t.parameters.properties).toHaveProperty(field);
        expect(t.endpointMapping.bodyMapping[field]).toBe(`$${field}`);
        expect(t.parameters.required).not.toContain(field);
      }
    }
  });

  it('sends the GPSR fields given and drops the others from the body', async () => {
    await run('etsy_edit_listing', {
      shop_id: 123,
      listing_id: 456,
      production_partner_ids: '11,22',
      gpsr_manufacturer_type: 'economic_operator',
      gpsr_manufacturer_id: 77,
      gpsr_responsible_person_type: 'seller',
    });
    expect(Object.fromEntries(new URLSearchParams(sent().data))).toEqual({
      production_partner_ids: '11,22',
      gpsr_manufacturer_type: 'economic_operator',
      gpsr_manufacturer_id: '77',
      gpsr_responsible_person_type: 'seller',
    });
  });

  it('reads the payment account by period, by entry and by the payments behind entries', async () => {
    const base = 'https://openapi.etsy.com/v3/application/shops/123/payment-account/ledger-entries';
    await run('etsy_list_ledger_entries', { shop_id: 123, min_created: 1764547200, max_created: 1767225600, limit: 100 });
    expect(sent().url).toBe(base);
    expect(sent().params).toEqual({ min_created: 1764547200, max_created: 1767225600, limit: 100 });
    expect(tool('etsy_list_ledger_entries').parameters.required).toEqual(['shop_id', 'min_created', 'max_created']);
    mockedAxios.mockClear();
    await run('etsy_get_ledger_entry', { shop_id: 123, ledger_entry_id: 9 });
    expect(sent().url).toBe(`${base}/9`);
    mockedAxios.mockClear();
    await run('etsy_list_ledger_entry_payments', { shop_id: 123, ledger_entry_ids: '42362821,69507139' });
    expect(sent().url).toBe(`${base}/payments`);
    expect(sent().params).toEqual({ ledger_entry_ids: '42362821,69507139' });
    expect((tool('etsy_list_ledger_entry_payments') as Tool & { description: string }).description).toMatch(/buyer data/);
  });

  it('replaces the personalization with a JSON body and never deletes questions unless told to', async () => {
    const personalization_questions = [
      { question_text: 'Name on the mug', question_type: 'text_input', required: true, max_allowed_characters: 20 },
    ];
    await run('etsy_replace_listing_personalization', { shop_id: 123, listing_id: 456, personalization_questions });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe('https://openapi.etsy.com/v3/application/shops/123/listings/456/personalization');
    expect(sent().data).toEqual({ personalization_questions });
    // Without this flag Etsy answers 409 instead of deleting missing questions.
    expect(sent().params ?? {}).not.toHaveProperty('supports_multiple_personalization_questions');
    mockedAxios.mockClear();
    await run('etsy_replace_listing_personalization', {
      shop_id: 123, listing_id: 456, personalization_questions, supports_multiple_personalization_questions: true,
    });
    expect(sent().params).toEqual({ supports_multiple_personalization_questions: true });
    const flag = tool('etsy_replace_listing_personalization').parameters.properties
      .supports_multiple_personalization_questions as { default?: unknown };
    expect(flag.default).toBeUndefined();
  });

  it('creates shipping profiles, destinations and upgrades form-urlencoded, with only the fields given', async () => {
    const profiles = 'https://openapi.etsy.com/v3/application/shops/123/shipping-profiles';
    const cost = { primary_cost: 4.9, secondary_cost: 0 };
    const days = { min_delivery_days: 2, max_delivery_days: 5 };
    for (const [name, params, method, url, body] of [
      ['etsy_add_shipping_profile', { shop_id: 123, title: 'DE', origin_country_iso: 'DE', destination_country_iso: 'DE', ...cost, ...days },
        'POST', profiles, 'title=DE&origin_country_iso=DE&primary_cost=4.9&secondary_cost=0&destination_country_iso=DE&min_delivery_days=2&max_delivery_days=5'],
      ['etsy_add_shipping_destination', { shop_id: 123, shipping_profile_id: 7, destination_region: 'eu', ...cost, ...days },
        'POST', `${profiles}/7/destinations`, 'primary_cost=4.9&secondary_cost=0&destination_region=eu&min_delivery_days=2&max_delivery_days=5'],
      ['etsy_edit_shipping_destination', { shop_id: 123, shipping_profile_id: 7, shipping_profile_destination_id: 8, primary_cost: 5 },
        'PUT', `${profiles}/7/destinations/8`, 'primary_cost=5'],
      ['etsy_add_shipping_upgrade', { shop_id: 123, shipping_profile_id: 7, type: 0, upgrade_name: 'Express', price: 6, secondary_price: 1 },
        'POST', `${profiles}/7/upgrades`, 'type=0&upgrade_name=Express&price=6&secondary_price=1'],
      ['etsy_edit_shipping_upgrade', { shop_id: 123, shipping_profile_id: 7, upgrade_id: 5, price: 7 },
        'PUT', `${profiles}/7/upgrades/5`, 'price=7'],
    ] as const) {
      mockedAxios.mockClear();
      await run(name, params);
      expect(`${name}:${sent().method}:${sent().url}`).toBe(`${name}:${method}:${url}`);
      expect(sent().headers['Content-Type']).toBe('application/x-www-form-urlencoded');
      expect(`${name}:${sent().data}`).toBe(`${name}:${body}`);
    }
  });

  it('puts the ids of the remaining new tools into the right path, encoded', async () => {
    const shop = 'https://openapi.etsy.com/v3/application/shops/123';
    for (const [name, params, method, url] of [
      ['etsy_list_shop_economic_operators', { shop_id: 123 }, 'GET', `${shop}/economic-operators`],
      ['etsy_get_economic_operator', { shop_id: 123, economic_operator_id: 4 }, 'GET', `${shop}/economic-operators/4`],
      ['etsy_read_listing_personalization', { listing_id: 456 }, 'GET', 'https://openapi.etsy.com/v3/application/listings/456/personalization'],
      ['etsy_delete_listing_personalization', { shop_id: 123, listing_id: 456 }, 'DELETE', `${shop}/listings/456/personalization`],
      ['etsy_list_shipping_carriers', { origin_country_iso: 'DE' }, 'GET', 'https://openapi.etsy.com/v3/application/shipping-carriers'],
      ['etsy_list_shipping_destinations', { shop_id: 123, shipping_profile_id: 7 }, 'GET', `${shop}/shipping-profiles/7/destinations`],
      ['etsy_remove_shipping_destination', { shop_id: 123, shipping_profile_id: 7, shipping_profile_destination_id: 8 }, 'DELETE', `${shop}/shipping-profiles/7/destinations/8`],
      ['etsy_remove_shipping_upgrade', { shop_id: 123, shipping_profile_id: 7, upgrade_id: 5 }, 'DELETE', `${shop}/shipping-profiles/7/upgrades/5`],
      ['etsy_remove_listing_video', { shop_id: 123, listing_id: 456, video_id: 3 }, 'DELETE', `${shop}/listings/456/videos/3`],
      ['etsy_remove_listing_file', { shop_id: 123, listing_id: 456, listing_file_id: 2 }, 'DELETE', `${shop}/listings/456/files/2`],
      ['etsy_get_economic_operator', { shop_id: 123, economic_operator_id: '../../users/1' }, 'GET', `${shop}/economic-operators/..%2F..%2Fusers%2F1`],
    ] as const) {
      mockedAxios.mockClear();
      await run(name, params);
      expect(`${name}:${sent().method}:${sent().url}`).toBe(`${name}:${method}:${url}`);
    }
  });

  it('does not reuse names customers gave their own Etsy tools', () => {
    const taken = [
      'etsy_update_listing', 'etsy_create_draft_listing', 'etsy_update_listing_inventory', 'etsy_upload_listing_image',
      'etsy_get_listing_inventory', 'etsy_get_seller_taxonomy', 'etsy_update_shop', 'etsy_create_shop_section',
    ];
    for (const name of taken) expect(tools.some((t) => t.name === name)).toBe(false);
  });
});
