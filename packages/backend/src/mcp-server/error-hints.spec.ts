import { codeHint, deriveErrorHint, hostFromAxiosConfig, providerErrorCode } from './error-hints';
import { getAdapter } from '../adapters/catalog';

describe('deriveErrorHint', () => {
  it('names the outbound address when a firewall in front of the API refuses the call', () => {
    // 3 Nov 2026: a self-hosted Bitrix24 behind an IP allowlist answered every
    // call with a 403 "Access Restricted" page; the model told the user the
    // webhook was broken.
    const hint = deriveErrorHint({
      host: 'crm.example.com',
      status: 403,
      body: '<!DOCTYPE html><html lang="en"><head><title>Access Restricted</title></head></html>',
      adapterSlug: 'bitrix24',
      cloud: true,
      egressIps: ['104.248.242.235'],
    });
    expect(hint).toMatch(/104\.248\.242\.235/);
    expect(hint).toMatch(/Retrying will not help/);
    // The vendor's own rule still wins: Bitrix24's HTML 404 is a wrong webhook URL.
    expect(
      deriveErrorHint({ status: 404, body: '<html><body>Not found</body></html>', adapterSlug: 'bitrix24', egressIps: ['1.2.3.4'] }),
    ).toMatch(/inbound webhook/);
    // A JSON permission error is not an allowlist.
    expect(
      deriveErrorHint({ host: 'crm.example.com', status: 403, body: { error: 'ACCESS_DENIED' }, egressIps: ['1.2.3.4'] }),
    ).toBeUndefined();
  });

  it('says nothing for an ordinary failure', () => {
    expect(
      deriveErrorHint({ host: 'api.example.com', status: 500, body: { message: 'boom' } }),
    ).toBeUndefined();
  });

  it('tells the model to have the connector re-authorized when a scope is missing', () => {
    const hint = deriveErrorHint({
      host: 'openapi.etsy.com',
      status: 403,
      body: { error: 'Access token lacks scope for this request (requires scope: listings_w).' },
    });
    expect(hint).toMatch(/Authorize with Provider/);
    expect(deriveErrorHint({ status: 403, body: { error: 'insufficient_scope' } })).toMatch(/Authorize/);
  });

  it('sends the model to the field list on an unknown Odoo field or model', () => {
    const field = deriveErrorHint({
      host: 'acme.odoo.com',
      status: 500,
      body: { name: 'builtins.ValueError', message: "Invalid field 'expense_policy' on 'product.product'" },
    });
    expect(field).toMatch(/fields_get/);
    expect(
      deriveErrorHint({ message: "JSON-RPC error 200: Odoo Server Error: Invalid field sale.order.commercial_partner_id in leaf ('x')" }),
    ).toMatch(/fields_get/);
    expect(
      deriveErrorHint({ message: "JSON-RPC error 200: Odoo Server Error: Object stock.production.lot doesn't exist" }),
    ).toMatch(/stock\.lot/);
  });

  it('asks for the record ids when an Odoo record method gets an empty args list', () => {
    // 7 Dec 2026: odoo_call_method with unlink / message_post and args [], 16 calls in 8 workspaces.
    expect(deriveErrorHint({ message: 'JSON-RPC error 200: Odoo Server Error: tuple index out of range' })).toMatch(
      /args \[\[42\]\]/,
    );
    // The same Python error from another API is not Odoo's.
    expect(deriveErrorHint({ message: 'IndexError: tuple index out of range' })).toBeUndefined();
  });

  it('names kwargs when the Odoo JSON-2 API misses a required argument', () => {
    const hint = deriveErrorHint({
      host: 'acme.odoo.com',
      status: 422,
      message: 'Request failed with status code 422',
      body: {
        name: 'werkzeug.exceptions.UnprocessableEntity',
        message: "missing a required argument: 'vals'",
        debug: 'File "/home/odoo/src/odoo/addons/rpc/controllers/json2.py", line 82, in web_json_2_rpc',
      },
    });
    expect(hint).toMatch(/kwargs \{"vals"/);
    expect(deriveErrorHint({ message: "TypeError: missing a required argument: 'vals'" })).toBeUndefined();
  });

  it('sends a retired Mercado Libre endpoint to Apply update', () => {
    const body = {
      message: 'Resource deprecated - client no longer allowed to consume this resource',
      error: 'ResourceDeprecated',
      status: 403,
    };
    expect(deriveErrorHint({ host: 'api.mercadolibre.com', status: 403, body })).toMatch(/Apply update/);
    expect(deriveErrorHint({ adapterSlug: 'mercado-libre', status: 403, body })).toMatch(/mercado_libre_get_item\b/);
    expect(deriveErrorHint({ host: 'api.example.com', status: 403, body })).toBeUndefined();
  });

  it('names phone when Odoo 18.3+ refuses the dropped mobile field on contacts', () => {
    // 10 Oct 2026: 28 calls in a day asked res.partner for mobile on Odoo 19.
    const rest = deriveErrorHint({
      host: 'acme.odoo.com',
      status: 500,
      body: { name: 'builtins.ValueError', message: "Invalid field 'mobile' on 'res.partner'" },
    });
    expect(rest).toMatch(/`phone`/);
    expect(
      deriveErrorHint({ message: "JSON-RPC error 200: Odoo Server Error: Invalid field res.partner.mobile in leaf ('mobile', '!=', False)" }),
    ).toMatch(/`phone`/);
    // Another model's own mobile field keeps the generic advice.
    expect(
      deriveErrorHint({ status: 500, body: { message: "Invalid field 'mobile' on 'hr.employee'" } }),
    ).toMatch(/fields_get/);
  });

  it('names raw when Odoo saas-19.3+ refuses an attachment sent as datas', () => {
    // Nov 2026: odoo_create on ir.attachment with `datas`, retried three times.
    const hint = deriveErrorHint({
      host: 'acme.odoo.com',
      status: 500,
      body: { name: 'builtins.AssertionError', message: '_check_contents should handle that' },
    });
    expect(hint).toMatch(/`raw`/);
    expect(hint).toMatch(/will not help/);
    expect(
      deriveErrorHint({
        status: 200,
        message: 'Odoo Server Error: AssertionError: _check_contents should handle that',
      }),
    ).toMatch(/`raw`/);
  });

  it('names raw when Odoo saas-19.3+ refuses datas on an attachment read', () => {
    // 26 Dec 2026: 12 reads in 4 workspaces (Odoo 20.0, saas-19.4) asked for datas first.
    for (const message of [
      "Invalid field 'datas' on 'ir.attachment'",
      "Invalid field 'datas' in 'ir.attachment'",
    ]) {
      const hint = deriveErrorHint({ host: 'acme.odoo.com', status: 500, body: { name: 'builtins.ValueError', message } });
      expect(hint).toMatch(/Ask for `raw`/);
      expect(hint).toMatch(/file_size/);
    }
    // Another model's datas field keeps the generic advice.
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'datas' on 'res.partner'" } }),
    ).not.toMatch(/Ask for `raw`/);
  });

  it('names is_company when Odoo saas-19.3+ refuses the dropped company_type field on contacts', () => {
    // Nov 2026: 5 workspaces on saas-19.3, saas-19.4 and 20.0 (read, create, write).
    const read = deriveErrorHint({
      host: 'acme.odoo.com',
      status: 500,
      body: { name: 'builtins.ValueError', message: "Invalid field 'company_type' on 'res.partner'" },
    });
    expect(read).toMatch(/`is_company`/);
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'company_type' in 'res.partner'" } }),
    ).toMatch(/`is_company`/);
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.KeyError', message: 'company_type', arguments: ['company_type'] } }),
    ).toMatch(/`is_company`/);
  });

  it('says a computed field that is not stored cannot be filtered or sorted', () => {
    // 22 Dec 2026: 80 errors in 31 workspaces despite the domain text.
    for (const message of [
      'Cannot convert mail.message.record_name to SQL because it is not stored',
      'Field ir.ui.menu.complete_name has no SQL representation because it is not stored in condition',
    ]) {
      const hint = deriveErrorHint({ host: 'acme.odoo.com', status: 500, body: { name: 'builtins.ValueError', message } });
      expect(hint).toMatch(/computed and not stored/);
      expect(hint).toMatch(/res_id/);
    }
  });

  it('points tracking_value_ids to mail.tracking.value', () => {
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'tracking_value_ids' on 'mail.message'" } }),
    ).toMatch(/mail\.tracking\.value/);
    expect(
      deriveErrorHint({
        status: 403,
        body: { name: 'odoo.exceptions.AccessError', message: 'You do not have enough rights to access the fields "tracking_value_ids" on Message' },
      }),
    ).toMatch(/mail_message_id/);
  });

  it('names note when Odoo 19 refuses notes on purchase.order', () => {
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'notes' on 'purchase.order'" } }),
    ).toMatch(/`note`/);
    // Other models keep the generic field hint.
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'notes' on 'sale.order'" } }),
    ).toMatch(/fields_get/);
  });

  it('gives the field-list hint for the "in" wording of create and write', () => {
    expect(
      deriveErrorHint({ status: 500, body: { name: 'builtins.ValueError', message: "Invalid field 'x_foo' in 'sale.order'" } }),
    ).toMatch(/fields_get/);
  });

  describe('SAP S/4HANA Cloud client credentials', () => {
    it('lists the four causes when the token request is refused', () => {
      const hint = deriveErrorHint({
        host: 'my123456-api.s4hana.cloud.sap',
        status: 401,
        message:
          'OAuth2 client_credentials: could not obtain an access token from my123456-api.s4hana.cloud.sap (HTTP 401: invalid_client). No request was sent to the API.',
      })!;
      expect(hint).toMatch(/-api\.s4hana\.cloud\.sap\/sap\/bc\/sec\/oauth2\/token/);
      expect(hint).toMatch(/not a BTP/);
      expect(hint).toMatch(/communication user/);
      expect(hint).toMatch(/active communication arrangement/);
      expect(hint).toMatch(/scope/);
    });

    it('names the missing arrangement on a 403 from the API', () => {
      expect(
        deriveErrorHint({ host: 'my123456-api.s4hana.cloud.sap', status: 403, body: 'Forbidden' }),
      ).toMatch(/SAP_COM_0008/);
    });
  });

  describe('Odoo API keys', () => {
    it('says the key has most likely expired on a JSON-2 401 "Invalid apikey"', () => {
      // As stored on the cloud, 14 Oct 2026 (63 calls, 5 workspaces in two weeks).
      const hint = deriveErrorHint({
        host: 'acme.odoo.com',
        status: 401,
        message:
          '401 UNAUTHORIZED: Request failed with status code 401: body={"name":"werkzeug.exceptions.Unauthorized","message":"Invalid apikey","arguments":["Invalid apikey",401]}',
      })!;
      expect(hint).toMatch(/expired/);
      expect(hint).toMatch(/1 Day/);
      expect(hint).toMatch(/"Persistent Key"/);
      expect(hint).toMatch(/ODOO_API_KEY/);
    });

    it('names the expired key next to a mismatch on a JSON-RPC Access Denied', () => {
      for (const message of [
        'JSON-RPC error 200: Odoo Server Error: Access Denied',
        'JSON-RPC error 200: Odoo Server Error: Access denied',
        'JSON-RPC error 0: Odoo Server Error: Access Denied',
      ]) {
        const hint = deriveErrorHint({ host: 'erp.example.com', message })!;
        expect(hint).toMatch(/ODOO_UID/);
        expect(hint).toMatch(/expired/);
        expect(hint).toMatch(/"Persistent Key"/);
      }
    });

    it('leaves an unrelated "Access Denied" page to the firewall rule, not the Odoo one', () => {
      const hint = deriveErrorHint({ host: 'example.com', status: 403, body: '<html><title>Access Denied</title></html>' });
      expect(hint).not.toMatch(/Odoo/);
      expect(hint).toMatch(/IP allowlist/);
    });
  });

  describe('weclapp', () => {
    it('explains unknown properties instead of letting the model guess spellings', () => {
      const hint = deriveErrorHint({
        host: 'purora.weclapp.com',
        status: 400,
        body: { detail: 'unknown property: orderItems.articleNumber', status: 400 },
      });
      expect(hint).toMatch(/fetch ONE record/);
      expect(hint).toMatch(/orderItems/);
    });

    it('names the right field for the spellings seen guessed in production', () => {
      const hint = deriveErrorHint({ host: 'x.weclapp.com', status: 400, body: { detail: 'unknown property: shippingAddress' } });
      expect(hint).toMatch(/`deliveryAddress` \(not `shippingAddress`\)/);
      expect(hint).toMatch(/`unitId` \(not `unitName`\)/);
    });

    it('first tells the model to retry without `properties`', () => {
      // 14 Oct 2026: ~50 failures in ten days, all guessed names in `properties`.
      const hint = deriveErrorHint({
        host: 'x.weclapp.com',
        status: 400,
        body: { detail: 'unknown property: openAmount' },
      })!;
      expect(hint).toMatch(/retry the same call with `properties` left out/);
      expect(hint.indexOf('left out')).toBeLessThan(hint.indexOf('camelCase'));
      expect(hint).toMatch(/no `customerNumber`/);
      expect(hint).toMatch(/`openAmount`/);
    });

    it('treats "unexpected filter property" the same way', () => {
      expect(
        deriveErrorHint({ host: 'x.weclapp.com', body: 'unexpected filter property' }),
      ).toMatch(/fetch ONE record/);
    });

    it('teaches the expression grammar when weclapp cannot parse the filter', () => {
      const hint = deriveErrorHint({
        host: 'purora.weclapp.com',
        status: 400,
        body: { detail: 'Expression contains errors' },
      });
      expect(hint).toMatch(/~ "%pattern%"/);
      expect(hint).toMatch(/like\/ilike do not exist/);
    });

    it('applies to hand-built tools on the same host, not only catalog ones', () => {
      expect(
        deriveErrorHint({ host: 'tenant.weclapp.com', body: 'unknown property: x' }),
      ).toBeDefined();
    });

    it('tells the model to send only changed fields when weclapp refuses a read-only one', () => {
      const hint = deriveErrorHint({
        host: 'x.weclapp.com',
        status: 400,
        body: {
          detail: 'Validation failed',
          validationErrors: [
            {
              detail: 'property statusHistory is read-only',
              errorCode: 'platform.read_only_property',
              location: 'statusHistory',
            },
          ],
        },
      });
      expect(hint).toMatch(/send only the fields that change/);
      expect(hint).toMatch(/ignoreMissingProperties=true/);
    });

    it('explains a stale version on an optimistic lock error', () => {
      const hint = deriveErrorHint({
        host: 'x.weclapp.com',
        status: 409,
        body: { detail: 'optimistic lock error', status: 409, type: '/webapp/view/api/errors.html#!/errors/optimistic_lock' },
      });
      expect(hint).toMatch(/Read the record again/);
      expect(hint).toMatch(/`version`/);
    });

    it('does not fire for another vendor that happens to say "unknown property"', () => {
      expect(
        deriveErrorHint({ host: 'api.other.com', body: 'unknown property: x' }),
      ).toBeUndefined();
    });
  });

  describe('login refused from a new country', () => {
    it('tells the model to hand over to the user, regardless of host', () => {
      const hint = deriveErrorHint({
        message: 'LOGIN_TOKEN: the service refused the login — authenticate_from_new_country',
      });
      expect(hint).toMatch(/confirm the login/);
      expect(hint).toMatch(/cannot be fixed by retrying/);
    });
  });
});

describe('hostFromAxiosConfig', () => {
  it('reads an absolute url', () => {
    expect(hostFromAxiosConfig({ url: 'https://a.weclapp.com/webapp/api/v2/article' })).toBe('a.weclapp.com');
  });

  it('combines a relative url with the baseURL', () => {
    expect(hostFromAxiosConfig({ baseURL: 'https://b.weclapp.com/webapp/api/v2', url: '/article' })).toBe('b.weclapp.com');
  });

  it('is undefined without a config', () => {
    expect(hostFromAxiosConfig(undefined)).toBeUndefined();
  });
});

describe('deriveErrorHint — SQL-backed customer APIs', () => {
  // Real failures from a customer connector on 2026-09-16: 16 errors in 155
  // calls, every one of them the model inventing filter grammar.
  it('names the boolean when SQL read a filter value as a column', () => {
    const hint = deriveErrorHint({
      status: 400,
      body: { message: 'Ungültiger Spaltenname "false".', error: 'Bad Request' },
    });
    expect(hint).toMatch(/Booleans are the usual culprit/);
  });

  it('answers the English phrasing of the same error', () => {
    const hint = deriveErrorHint({
      status: 400,
      body: { message: "Invalid column name 'false'." },
    });
    expect(hint).toMatch(/was not quoted/);
  });

  it('tells the model that a parenthesised IN list is the problem, not the value', () => {
    const hint = deriveErrorHint({
      status: 400,
      body: {
        message:
          'Falsche Syntax in der Nähe von ")".\r\nUngültige Verwendung der Option NEXT in der FETCH-Anweisung.',
      },
    });
    expect(hint).toMatch(/one call per value/);
  });

  it('tells the model to drop the field list rather than permute spellings', () => {
    const hint = deriveErrorHint({
      status: 400,
      body: { message: 'Invalid field in selected fields: exit_date' },
    });
    expect(hint).toMatch(/`fields` omitted/);
  });

  // Jev answers `type: "bool"` (and a top-level field it does not know) with a
  // bare "Invalid request." that names neither the question nor the field.
  it('spells out the Jev question shapes when TypeSafe says only "Invalid request."', () => {
    const hint = deriveErrorHint({
      host: 'api.typesafe.ai',
      status: 400,
      body: { detail: { error_type: 'api_usage_error', message: 'Invalid request.' } },
    });
    expect(hint).toMatch(/there is no "bool"/);
    expect(
      deriveErrorHint({ host: 'api.example.com', status: 400, body: { message: 'Invalid request.' } }),
    ).toBeUndefined();
  });

  it('reads Figma\'s "File not found" on dev resources as missing Dev Mode, not a missing file', () => {
    const read = deriveErrorHint({
      host: 'api.figma.com',
      status: 404,
      body: { error: true, status: 404, message: 'File not found', i18n: 'error.not_found' },
    });
    expect(read).toMatch(/Dev Mode/);
    const write = deriveErrorHint({
      host: 'api.figma.com',
      status: 400,
      message: 'The API answered with an error in a successful response: File not found',
      body: { links_created: [], errors: [{ file_key: 'k', node_id: '1:2', error: 'File not found' }] },
    });
    expect(write).toBe(read);
    expect(deriveErrorHint({ host: 'api.figma.com', status: 404, body: { status: 404, err: 'Not found' } })).toBeUndefined();
  });

  it('tells the user to install the Shopify app when the token answers app_not_installed', () => {
    const hint = deriveErrorHint({
      host: 'acme.myshopify.com',
      status: 400,
      message: 'Request failed with status code 400',
      body: '<title>400 - Oauth error app_not_installed</title>',
    });
    expect(hint).toMatch(/Install app/);
    expect(deriveErrorHint({ host: 'example.com', status: 400, body: 'app_not_installed' })).toBeUndefined();
  });

  it('names the scope to add when Shopify denies a field, the top failure of working Shopify connectors', () => {
    // As stored for failed calls in Oct-Nov 2026: with and without the scope named.
    const bare =
      'GraphQL errors: [{"message":"Access denied for orders field.","locations":[{"line":1,"column":124}],"extensions":{"code":"ACCESS_DENIED","documentation":"https://shopify.dev/api/usage/access-scopes"},"path":["orders"]}]';
    const named =
      'GraphQL errors: [{"message":"Access denied for themes field. Required access: `read_themes` access scope.","extensions":{"code":"ACCESS_DENIED"}}]';
    for (const message of [bare, named]) {
      const hint = deriveErrorHint({ host: 'acme.myshopify.com', status: 200, message })!;
      expect(hint).toMatch(/no access scope/);
      expect(hint).toMatch(/Versions page, click Release/);
      expect(hint).toMatch(/approve the new access/);
      // Not the OAuth advice: a Shopify connector has no "Authorize with Provider".
      expect(hint).not.toMatch(/Authorize with Provider/);
    }
    // Protected customer data is its own case, and another host is left alone.
    expect(
      deriveErrorHint({
        host: 'acme.myshopify.com',
        status: 200,
        message: 'GraphQL errors: [{"message":"This app is not approved to access the Customer object.","extensions":{"code":"ACCESS_DENIED"}}]',
      }),
    ).toMatch(/API access requests/);
    expect(deriveErrorHint({ host: 'api.example.com', status: 200, message: bare })).toBeUndefined();
  });

  it("gives the Shopify adapter's own words for a token refusal Shopify names by code", () => {
    const verifyHints = getAdapter('shopify')!.verifyHints;
    const refusal = (code: string) =>
      deriveErrorHint({
        host: 'acme.myshopify.com',
        status: 400,
        message: `400 Bad Request: Request failed with status code 400: body={"error":"${code}","error_description":"x"}`,
        adapterSlug: 'shopify',
        verifyHints,
        connectorPage: 'https://amcp.example/connectors/c1',
      })!;
    expect(refusal('shop_not_permitted')).toMatch(/different Shopify organizations/);
    expect(refusal('shop_not_permitted')).toMatch(/Retrying will not help\. The connector's settings are at https:\/\/amcp\.example\/connectors\/c1/);
    expect(refusal('application_cannot_be_found')).toMatch(/no app with this Client ID/);
    // The rule keyed on the host still answers first.
    expect(refusal('app_not_installed')).toMatch(/Tell the user exactly that/);
    // A code the adapter has no hint for: nothing is invented.
    expect(refusal('something_else')).toBeUndefined();
  });

  it('sends the Shopify owner to protected customer data access', () => {
    const hint = deriveErrorHint({
      host: 'acme.myshopify.com',
      status: 200,
      message: 'GraphQL errors: [{"message":"This app is not approved to access the Customer object."}]',
    });
    expect(hint).toMatch(/API access requests/);
  });

  it('points an account-level Printful token at store_id', () => {
    const hint = deriveErrorHint({
      host: 'api.printful.com',
      status: 400,
      body: { code: 400, result: 'This endpoint requires `store_id`!' },
    });
    expect(hint).toMatch(/printful_list_stores/);
  });

  it('tells the model to send Etsy property values back complete', () => {
    const hint = deriveErrorHint({
      host: 'openapi.etsy.com',
      status: 400,
      body: { error: "Expected string value for 'property_name' (got NULL)." },
    });
    expect(hint).toMatch(/etsy_read_listing_inventory/);
  });

  describe('Etsy tag limit', () => {
    const refusal = { error: 'There was a problem with /tags : cannot be more than 20 characters' };

    it('names each tag over the limit with its length, and nothing else from the call', () => {
      const hint = deriveErrorHint({
        host: 'openapi.etsy.com',
        status: 400,
        body: refusal,
        args: { tags: 'mug, handmade ceramic coffee mug,blue,personalised gift for her', title: 'Secret title' },
      });
      expect(hint).toBe(
        'tag "handmade ceramic coffee mug" has 27 characters; tag "personalised gift for her" has 25 characters; ' +
          'Etsy allows at most 20 characters per tag on English listings. ' +
          'Shorten or replace them and call again with the other tags unchanged.',
      );
      expect(hint).not.toMatch(/mug,|blue|Secret/);
    });

    it('takes the limit from Etsy\'s message and counts an emoji as one character', () => {
      const hint = deriveErrorHint({
        adapterSlug: 'etsy',
        body: { error: 'There was a problem with /tags : cannot be more than 5 characters' },
        args: { tags: ['🎁🎁🎁🎁🎁', 'gifts!'] },
      });
      expect(hint).toBe(
        'tag "gifts!" has 6 characters; Etsy allows at most 5 characters per tag on English listings. ' +
          'Shorten or replace it and call again with the other tags unchanged.',
      );
    });

    it('reads the limit from the array-shaped refusal of a new draft listing', () => {
      // etsy_create_listing_draft, Nov 2026.
      const hint = deriveErrorHint({
        host: 'openapi.etsy.com',
        status: 400,
        body: [{ path: '/tags', type: 'too_long', message: 'cannot be more than 20 characters', transformed: false }],
        args: { tags: ['mug', 'handmade ceramic coffee mug'] },
      });
      expect(hint).toBe(
        'tag "handmade ceramic coffee mug" has 27 characters; Etsy allows at most 20 characters per tag on English listings. ' +
          'Shorten or replace it and call again with the other tags unchanged.',
      );
    });

    it('still states the limit when the arguments hold no tag over it', () => {
      expect(deriveErrorHint({ host: 'openapi.etsy.com', status: 400, body: refusal, args: {} })).toBe(
        'Etsy allows at most 20 characters per tag on English listings. Shorten every longer tag (spaces count) and call again.',
      );
    });

    it('cuts a very long tag when quoting it', () => {
      const hint = deriveErrorHint({ host: 'openapi.etsy.com', body: refusal, args: { tags: 'x'.repeat(500) } });
      expect(hint).toMatch(new RegExp(`^tag "${'x'.repeat(60)}…" has 500 characters;`));
    });

    it('says nothing for the same text from another API', () => {
      expect(deriveErrorHint({ host: 'api.example.com', status: 400, body: refusal, args: { tags: 'x'.repeat(30) } })).toBeUndefined();
    });
  });

  it('still says nothing about an error it does not recognise', () => {
    expect(deriveErrorHint({ status: 500, body: { message: 'boom' } })).toBeUndefined();
  });

  describe('Telegram', () => {
    const host = 'api.telegram.org';
    it('points at the bot token on a 404 Not Found', () => {
      expect(
        deriveErrorHint({ host, status: 404, body: { ok: false, error_code: 404, description: 'Not Found' } }),
      ).toMatch(/TELEGRAM_BOT_TOKEN/);
    });
    it('explains how a bot reaches a chat', () => {
      expect(
        deriveErrorHint({ host, status: 400, body: { description: 'Bad Request: chat not found' } }),
      ).toMatch(/pressed Start/);
      expect(
        deriveErrorHint({ host, status: 403, body: { description: "Forbidden: bot can't initiate conversation with a user" } }),
      ).toMatch(/pressed Start/);
    });
    it('gives the new id when a group became a supergroup', () => {
      expect(
        deriveErrorHint({
          host,
          status: 400,
          body: { description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -1004376396847 } },
        }),
      ).toMatch(/migrate_to_chat_id/);
    });
    it('explains a photo URL Telegram could not fetch', () => {
      expect(
        deriveErrorHint({ host, status: 400, body: { description: 'Bad Request: failed to get HTTP URL content' } }),
      ).toMatch(/public https link/);
    });
    it('asks for a chat_id when the connector has no default chat', () => {
      expect(
        deriveErrorHint({ host, status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: chat_id is empty' } }),
      ).toMatch(/TELEGRAM_DEFAULT_CHAT_ID is empty.*telegram_bot_get_updates/);
    });
    it('stays quiet for another host answering Not Found', () => {
      expect(deriveErrorHint({ host: 'api.example.com', status: 404, body: '"Not Found"' })).toBeUndefined();
    });
  });

  describe('Outlook search paging', () => {
    const body = { error: { code: 'SearchWithSkip', message: 'This request does not support skip with search.' } };
    it('points at skip_token when Graph refuses skip with search', () => {
      expect(deriveErrorHint({ adapterSlug: 'microsoft-outlook', host: 'graph.microsoft.com', status: 400, body })).toMatch(/skip_token.*\$skiptoken/);
      expect(deriveErrorHint({ host: 'graph.microsoft.com', status: 400, body })).toMatch(/without skip/);
    });
    it('stays quiet for the same code from another API', () => {
      expect(deriveErrorHint({ host: 'api.example.com', status: 400, body })).toBeUndefined();
    });
  });

  it('tells the model to split Lexware overdue from other statuses', () => {
    expect(
      deriveErrorHint({
        host: 'api.lexware.io',
        status: 400,
        body: { message: "voucherStatus filter 'overdue' cannot be used in combination with other states" },
      }),
    ).toMatch(/one call with voucherStatus=overdue/);
  });
});

describe('deriveErrorHint: generative AI APIs', () => {
  const gemini = 'generativelanguage.googleapis.com';
  const openai = 'api.openai.com';

  it('explains the Gemini failures a retry cannot fix', () => {
    expect(
      deriveErrorHint({
        host: gemini,
        status: 400,
        body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
      }),
    ).toContain('aistudio.google.com/apikey');
    expect(
      deriveErrorHint({ host: gemini, status: 429, body: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota' } } }),
    ).toMatch(/rate limit reached.*Do not retry in a loop/);
    expect(
      deriveErrorHint({ host: gemini, status: 404, body: { error: { message: 'models/gemini-9-ultra is not found for API version v1beta, or is not supported for generateContent.' } } }),
    ).toMatch(/gemini_list_models/);
    expect(
      deriveErrorHint({ host: gemini, status: 400, body: { error: { status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } } }),
    ).toMatch(/billing/);
    expect(deriveErrorHint({ host: gemini, status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } } })).toMatch(
      /API restrictions/,
    );
  });

  it('reads the safety blocks that the gemini adapter turns into errors', () => {
    expect(
      deriveErrorHint({ host: gemini, status: 400, message: 'The API answered with an error in a successful response: SAFETY' }),
    ).toMatch(/safety or content filters/);
    expect(
      deriveErrorHint({ host: gemini, status: 400, message: 'The API answered with an error in a successful response: IMAGE_SAFETY Unable to show the generated image.' }),
    ).toMatch(/Retrying the same request will not help/);
    expect(
      deriveErrorHint({ host: gemini, status: 400, body: { error: { message: "Invalid value at 'safety_settings[0].category'" } } }),
    ).toBeUndefined();
  });

  it('explains the OpenAI failures a retry cannot fix', () => {
    expect(
      deriveErrorHint({ host: openai, status: 401, body: { error: { message: 'Incorrect API key provided: sk-abc***', code: 'invalid_api_key' } } }),
    ).toContain('platform.openai.com/api-keys');
    expect(
      deriveErrorHint({ host: openai, status: 429, body: { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } } }),
    ).toMatch(/add credit/);
    expect(
      deriveErrorHint({ host: openai, status: 429, body: { error: { message: 'Rate limit reached for gpt-image-1-mini', code: 'rate_limit_exceeded' } } }),
    ).toMatch(/Do not retry in a loop/);
    expect(
      deriveErrorHint({ host: openai, status: 403, body: { error: { message: 'Your organization must be verified to use the model `gpt-image-2`.' } } }),
    ).toMatch(/Verify Organization/);
    expect(
      deriveErrorHint({ host: openai, status: 404, body: { error: { message: 'The model `gpt-9` does not exist or you do not have access to it.', code: 'model_not_found' } } }),
    ).toMatch(/openai_list_models/);
    expect(
      deriveErrorHint({ host: openai, status: 400, body: { error: { message: 'Your request was rejected by the safety system.', code: 'moderation_blocked' } } }),
    ).toMatch(/safety system refused/);
  });

  it('stays quiet for these phrases on other hosts', () => {
    expect(deriveErrorHint({ host: 'api.example.com', status: 429, body: { error: 'insufficient_quota' } })).toBeUndefined();
    expect(deriveErrorHint({ host: 'api.example.com', status: 400, message: 'SAFETY' })).toBeUndefined();
  });
});

describe('deriveErrorHint: web search APIs for agents', () => {
  const tavily = 'api.tavily.com';
  const perplexity = 'api.perplexity.ai';
  const serpapi = 'serpapi.com';

  it('reads the Tavily answers documented in its OpenAPI document', () => {
    expect(deriveErrorHint({ host: tavily, status: 401, body: { detail: { error: 'Unauthorized: missing or invalid API key.' } } })).toContain('app.tavily.com');
    expect(
      deriveErrorHint({ host: tavily, status: 432, body: { detail: { error: "This request exceeds your plan's set usage limit." } } }),
    ).toMatch(/used up its credits/);
    expect(deriveErrorHint({ host: tavily, status: 433, body: { detail: { error: 'This request exceeds the pay-as-you-go limit.' } } })).toMatch(/pay-as-you-go/);
    expect(deriveErrorHint({ host: tavily, status: 429, body: { detail: { error: 'Your request has been blocked due to excessive requests.' } } })).toMatch(
      /Do not retry in a loop/,
    );
    expect(deriveErrorHint({ host: tavily, status: 400, body: { detail: { error: 'Query is too short. Min query length is 2 characters.' } } })).toMatch(
      /at least 2 characters/,
    );
    expect(deriveErrorHint({ host: tavily, status: 422, body: { detail: [{ loc: ['body', 'extract_depth'] }] } })).toMatch(/names it/);
  });

  it('reads Perplexity 401 as a wrong key or no credits, and its rate and validation errors', () => {
    expect(
      deriveErrorHint({ host: perplexity, status: 401, body: { error: { message: 'Invalid API key provided.', type: 'invalid_api_key', code: 401 } } }),
    ).toMatch(/no API credits left/);
    expect(deriveErrorHint({ host: perplexity, status: 429, body: { error: { message: 'Too many requests' } } })).toMatch(/usage tier/);
    expect(deriveErrorHint({ host: perplexity, status: 400, body: { error: { message: 'Invalid model' } } })).toMatch(/perplexity_list_models/);
  });

  it('reads the SerpApi status codes', () => {
    expect(
      deriveErrorHint({ host: serpapi, status: 401, body: { error: 'Invalid API key. Your API key should be here: https://serpapi.com/manage-api-key' } }),
    ).toContain('serpapi.com/manage-api-key');
    expect(deriveErrorHint({ host: serpapi, status: 429, body: { error: 'Your account has run out of searches.' } })).toMatch(/serpapi_get_account/);
    expect(deriveErrorHint({ host: serpapi, status: 400, body: { error: 'Unsupported `NOPE` data type parameter.' } })).toMatch(/serpapi_search_locations/);
    expect(deriveErrorHint({ host: serpapi, status: 403, body: { error: 'Forbidden' } })).toMatch(/dashboard/);
  });

  it('stays quiet for these statuses on other hosts', () => {
    expect(deriveErrorHint({ host: 'api.example.com', status: 432 })).toBeUndefined();
    expect(deriveErrorHint({ host: 'example-serpapi.com', status: 401 })).toBeUndefined();
  });
});

describe('Meta Graph API error 190', () => {
  const graph = 'graph.facebook.com';
  const body = (subcode?: number) => ({
    error: { message: 'Error validating access token', type: 'OAuthException', code: 190, error_subcode: subcode },
  });

  it('tells an expired token from a session that ended and from an invalid one', () => {
    expect(deriveErrorHint({ host: graph, status: 400, body: body(463) })).toMatch(/has expired.*META_APP_ID/);
    for (const subcode of [458, 460, 467]) {
      expect(deriveErrorHint({ host: graph, status: 401, body: body(subcode) })).toMatch(/ended this token's session/);
    }
    expect(deriveErrorHint({ host: graph, status: 400, body: body() })).toMatch(/invalid, revoked/);
    // The body arrives as text from some paths.
    expect(deriveErrorHint({ host: 'graph.instagram.com', status: 400, body: JSON.stringify(body(467)) })).toMatch(/ended/);
  });

  it('stays quiet for other Meta errors and other hosts', () => {
    expect(deriveErrorHint({ host: graph, status: 400, body: { error: { code: 4, message: 'rate' } } })).toBeUndefined();
    expect(deriveErrorHint({ host: 'api.example.com', status: 400, body: body(467) })).toBeUndefined();
  });
});

describe('providerErrorCode', () => {
  it("reads the code out of a provider's refusal", () => {
    expect(providerErrorCode('Request failed with status code 400: {"error":"app_not_installed","error_description":"The application is not installed on this shop."}')).toBe('app_not_installed');
    expect(providerErrorCode('<title>400 - Oauth error shop_not_permitted</title>')).toBe('shop_not_permitted');
    expect(providerErrorCode('{"errors":[{"extensions":{"code":"ACCESS_DENIED"}}]}')).toBe('ACCESS_DENIED');
  });

  it('takes no sentence, number or key for a code', () => {
    expect(providerErrorCode('{"errors":"Not Found"}')).toBeUndefined();
    expect(providerErrorCode('{"error":"Could not find the shop"}')).toBeUndefined();
    expect(providerErrorCode('{"code":404}')).toBeUndefined();
    expect(providerErrorCode(`{"error":"${'k9'.repeat(20)}"}`)).toBeUndefined();
    expect(providerErrorCode(`{"error":"${'x'.repeat(41)}"}`)).toBeUndefined();
    expect(providerErrorCode('')).toBeUndefined();
    expect(providerErrorCode(undefined)).toBeUndefined();
  });

  it('reads a numbered code only of a family the adapter has hints for', () => {
    const body = '{"msg":"IP is not in the whitelist","code":"openapi00002"}';
    const hints = { '401': 'x', openapi00001: 'x' };
    expect(providerErrorCode(body, hints)).toBe('openapi00002');
    expect(providerErrorCode(body)).toBeUndefined();
    expect(providerErrorCode('{"code":"apikey12345678"}', hints)).toBeUndefined();
    expect(providerErrorCode('{"code":"openapi000020000200002"}', hints)).toBeUndefined();
  });
});

describe('a refusal by the IP whitelist at a tool call', () => {
  it("gives SHEIN's own advice and the address to add", () => {
    const hint = deriveErrorHint({
      status: 403,
      body: { code: 'openapi00002', msg: 'refused' },
      verifyHints: getAdapter('shein')!.verifyHints,
      adapterSlug: 'shein',
      egressIps: ['203.0.113.7'],
    });
    expect(hint).toContain("IP whitelist (openapi00002)");
    expect(hint).toContain('This AnythingMCP server calls from 203.0.113.7.');
  });
});

describe('codeHint', () => {
  const hints = { app_not_installed: 'Install it.', not_found: 'Wrong address.', '404': 'Wrong address.' };

  it('finds the hint filed under the code, in either case', () => {
    expect(codeHint(hints, 'app_not_installed')).toBe('Install it.');
    expect(codeHint(hints, 'APP_NOT_INSTALLED')).toBe('Install it.');
  });

  it('leaves the failure kinds to the classifier and never reaches the prototype', () => {
    // `not_found` in the body of a missing record is not a refused setup.
    expect(codeHint(hints, 'not_found')).toBeUndefined();
    expect(codeHint(hints, 'constructor')).toBeUndefined();
    expect(codeHint(hints, undefined)).toBeUndefined();
    expect(codeHint(undefined, 'app_not_installed')).toBeUndefined();
  });
});
