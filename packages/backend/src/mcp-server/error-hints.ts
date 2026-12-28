/**
 * Turns a raw upstream failure into a one-line hint the AI client can act on.
 *
 * WHY. The tool result already carries the vendor's response body, and that is
 * the right thing to keep: it names the real cause. But some vendors phrase it
 * in a way that sends the model into a loop. weclapp answers "unknown property:
 * articleNumber" and the model tries "articleName", "article.number", … for
 * ten calls in a row (194 failures in one week from a single starter
 * workspace). Sorare answers `authenticate_from_new_country`, which no model
 * can fix by retrying — only the human can, by confirming the login from the
 * vendor's email. The hint says what to do instead of what went wrong.
 *
 * WHERE IT APPLIES. Rules are keyed on the upstream host (so a hand-built tool
 * against the same API gets the same help as a catalog one) or on the error
 * text itself when the host is not known. Everything here is advisory: a hint
 * is appended, never substituted for the vendor's own message.
 */

import { egressAddressNote, ipRefusalHint, looksLikeIpRefusal } from '../connectors/egress';
import {
  WOOCOMMERCE_CANNOT_VIEW_HINT,
  WOOCOMMERCE_UNKNOWN_KEY_HINT,
  wooCommerceAuthHint,
} from '../adapters/woocommerce-setup';

const WOOCOMMERCE_CANNOT_VIEW_TOOL_HINT = `${WOOCOMMERCE_CANNOT_VIEW_HINT} Retrying will not help.`;
const WOOCOMMERCE_UNKNOWN_KEY_TOOL_HINT = `${WOOCOMMERCE_UNKNOWN_KEY_HINT} Retrying will not help.`;

export interface ErrorHintInput {
  /** Upstream host the request went to, if known (e.g. `purora.weclapp.com`). */
  host?: string | null;
  /** HTTP status of the upstream answer, if any. */
  status?: number;
  /** The engine's own error message. */
  message?: string;
  /** The upstream response body, raw. */
  body?: unknown;
  /**
   * The catalog adapter the connector was installed from, if any. Lets a
   * rule speak for an API that runs on the customer's own host (TallyPrime,
   * JTL-Wawi, a Bitrix24 box), where the host says nothing.
   */
  adapterSlug?: string;
  /**
   * The adapter's `verifyHints`: what the setup check says when this status
   * comes back. Used for a refused credential (401) that no rule here
   * covers, and for a refusal whose error code the adapter has a hint for,
   * so a connector saved without a passing check hears the same advice at
   * its first call.
   */
  verifyHints?: Record<string, VerifyHint>;
  /** The connector's page in AnythingMCP, linked from a credential hint. */
  connectorPage?: string;
  /** AnythingMCP Cloud (DEPLOYMENT_MODE=cloud) rather than self-hosted. */
  cloud?: boolean;
  /** The addresses this instance calls out from (EGRESS_IPS), named when a server refuses them. */
  egressIps?: string[];
  /** The call went through the proxy / web-unblocker, whose addresses change. */
  usedProxy?: boolean;
  /**
   * The tool arguments the caller sent. Only a rule that has to name the
   * offending value reads them (Etsy's tag limit), and it quotes nothing
   * but that value back.
   */
  args?: Record<string, unknown>;
}

const MISSING_SCOPE_HINT =
  'The connector was authorized without a permission this tool needs (the error names it). ' +
  'Retrying will not help: ask the user to open this connector in AnythingMCP and click ' +
  '"Authorize with Provider" again, which requests the missing permission, then retry.';

// Atlassian's Rovo MCP server with a personal API token (Basic email:token).
// Two setups the old form accepted failed every call this way on Cloud: a
// token pasted twice (initialize answers 401 invalid_token) and a token
// created without scopes (every tool says it cannot resolve the user scopes).
const ATLASSIAN_TOKEN_REFUSED_HINT =
  'Atlassian refused the email and token together. Retrying will not help: ask the user to check, ' +
  "in this connector's settings in AnythingMCP, that the email is the token owner's, the token is " +
  'pasted once and not revoked, and that an Atlassian organization admin has enabled API-token ' +
  'authentication for the Rovo MCP server (Atlassian Administration > Rovo > Rovo MCP server settings).';
const ATLASSIAN_UNSCOPED_TOKEN_HINT =
  'This Atlassian API token has no scopes, so every Jira and Confluence tool is refused. Retrying will ' +
  "not help: ask the user to create an 'API token with scopes' at id.atlassian.com > Security > API " +
  'tokens with the agent-interface scopes (read:jira:agent-interface, search:jira:agent-interface, ' +
  'read:confluence:agent-interface, search:confluence:agent-interface, and the write scopes they ' +
  "want), and paste it into this connector's API token setting in AnythingMCP.";

export const ODOO_FIELD_HINT =
  'That field does not exist on this model in this Odoo database; field names differ between ' +
  'Odoo versions and installed apps. Do not guess another spelling: list the model\'s fields ' +
  'first (odoo_fields_get, or fields_get on the model) and use only the names it returns.';

// Odoo 18.3 dropped `mobile` from contacts (res.partner, and res.users through
// it); one number field is left. On 10 Oct 2026 a scheduled job asked for it 28
// times in a day on Odoo 19, and the generic field hint did not stop it.
// Odoo saas-19.3 and later (20.0 included) dropped `company_type` from
// contacts; Odoo 19.0 and older still have it. In the first week of Nov 2026
// it failed in 5 workspaces (read, search_read, create, and a KeyError on write).
const ODOO_PARTNER_COMPANY_TYPE_HINT =
  'This Odoo database (saas-19.3 or later) has no `company_type` field on contacts. Use the ' +
  'boolean `is_company` instead: true for a company, false for a person, in fields, domains ' +
  'and values alike. Leave `company_type` out and call again.';

// Odoo saas-19.3 and later dropped `datas` from ir.attachment: a create that
// sends it fails with "AssertionError: _check_contents should handle that".
// The adapters say so in their instructions (#1929), but clients often do not
// show those to the model, which then retried with `datas` (Nov 2026).
const ODOO_ATTACHMENT_RAW_HINT =
  'This Odoo database (saas-19.3 or later) has no `datas` field on ir.attachment. Send the same ' +
  'base64 content as `raw` instead of `datas` and call again. Retrying with `datas` will not help.';

// The same field on a read: "Invalid field 'datas' on 'ir.attachment'" (Odoo
// 20.0, saas-19.4). The tool text names `raw` since v0.55.46, yet on 26 Dec
// 2026 reads still asked for `datas` first 12 times in 4 workspaces. File
// contents arrive as base64 in the tool result, so the hint also says to read
// the size first and fetch one file at a time.
const ODOO_ATTACHMENT_RAW_READ_HINT =
  'This Odoo database (saas-19.3 or later) has no `datas` field on ir.attachment. Ask for `raw` ' +
  'instead of `datas` in fields and call again. The content comes back as base64: read name, ' +
  'mimetype and file_size first, and fetch `raw` only for the files you need, one at a time.';

// A computed field that is not stored has no column: Odoo refuses it in a
// domain or an order ("Cannot convert mail.message.record_name to SQL because
// it is not stored", "Field has no SQL representation because it is not
// stored"). The adapters' domain text says so since #2161, yet on 22 Dec 2026
// it still failed 80 times in 31 workspaces; the model needs it at error time.
const ODOO_NOT_STORED_HINT =
  'That field is computed and not stored, so Odoo cannot filter or sort on it. Remove it from ' +
  'domain and order: read it in fields and filter or sort the rows yourself, or check ' +
  'searchable / sortable with odoo_fields_get first. For mail.message, filter by model and ' +
  'res_id (look up the record id by its name first) instead of record_name.';

// mail.message refuses tracking_value_ids over the API (Invalid field, or an
// AccessError for a non-admin key); the tracked changes are their own model.
const ODOO_TRACKING_VALUES_HINT =
  'mail.message does not give tracking_value_ids over the API. Read the tracked changes from the ' +
  'mail.tracking.value model instead, filtered by its message field (mail_message_id), and leave ' +
  'tracking_value_ids out of the mail.message call.';

// Odoo 19 renamed purchase.order `notes` (terms and conditions) to `note`;
// older versions still have `notes`. 0 successes with `notes` on Odoo 19 in Dec 2026.
const ODOO_PURCHASE_NOTE_HINT =
  'This Odoo database (Odoo 19 or later) has no `notes` field on purchase.order: the terms and ' +
  'conditions are in `note`. Use `note` instead of `notes` and call again.';

const ODOO_PARTNER_MOBILE_HINT =
  'Odoo 18.3 and later (Odoo 19 included) have no `mobile` field on contacts: every number is ' +
  'in `phone`. Ask for `phone` instead and leave `mobile` out of fields and domains.';

// Since Odoo 18 an API key expires. The "New API Key" dialog asks for a
// Duration and preselects "1 Day", so a connector that worked yesterday answers
// 401 "Invalid apikey" today (several workspaces in October 2026). Only an
// administrator is offered "Persistent Key"; other users get at most what
// their group allows (90 days for internal users by default).
const ODOO_EXPIRED_KEY_HINT =
  'Odoo refused the API key. Since Odoo 18 API keys expire, and the key dialog preselects a ' +
  'duration of 1 Day, so a key that worked before has most likely expired (or was deleted). ' +
  'Retrying will not help: tell the user to create a new key in Odoo (avatar → My Profile / ' +
  'Preferences → Account Security → New API Key) with Duration "Persistent Key" (offered to ' +
  'administrators) or the longest duration offered, such as 3 Months, and paste it into the ' +
  'connector\'s ODOO_API_KEY in AnythingMCP.';

const ODOO_ACCESS_DENIED_HINT =
  'Odoo answered Access Denied: the API key, the user ID and the database name do not belong ' +
  'together, or the key has expired (since Odoo 18 keys expire, and the key dialog preselects ' +
  '1 Day). Retrying will not help: tell the user to check ODOO_DB and ODOO_UID in AnythingMCP ' +
  'and, if they are right, to create a new key (My Profile / Preferences → Account Security → ' +
  'New API Key) with Duration "Persistent Key" (administrators) or the longest duration ' +
  'offered, and paste it into ODOO_API_KEY.';

// JSON-2 answers a request that names no database it serves with an HTML 404
// "No database is selected". Seen when ODOO_DB was empty or wrong, and when
// ODOO_URL was saved with /web after the host, so the calls went to
// /web/json/2.
const ODOO_NO_DATABASE_HINT =
  'Odoo answered 404 "No database is selected": the request did not name a database this Odoo ' +
  'serves. Retrying will not help. Tell the user to open the connector in AnythingMCP and check ' +
  '(1) ODOO_URL: only the address up to the host, e.g. https://mycompany.odoo.com, with nothing ' +
  'after it (no /web, no /odoo); (2) ODOO_DB: the database name, on Odoo Online usually the ' +
  'subdomain, otherwise the name shown on /web/database/selector or after ?db= in the address bar.';

// JSON-2 answers a request without a bearer token with werkzeug's 401 "User
// not authenticated, use an API key". A wrong or expired key says "Invalid
// apikey" instead (ODOO_EXPIRED_KEY_HINT).
const ODOO_KEY_NOT_SENT_HINT =
  'Odoo received no API key with this request ("User not authenticated"): ODOO_API_KEY is empty, ' +
  'or the key is not sent as an "Authorization: Bearer <key>" header. Retrying will not help. Tell ' +
  'the user to paste the key into ODOO_API_KEY in the connector settings in AnythingMCP (create one ' +
  'in Odoo under My Profile → Account Security → New API Key, Duration "Persistent Key" or the ' +
  'longest offered); a connector built by hand must send it as a Bearer token.';

// The client_credentials token of a communication arrangement comes from the
// tenant's own API host. A BTP token URL, a client that is not the
// arrangement's communication user, a missing arrangement or a scope it does
// not grant all end in a refusal that names none of them.
const S4HANA_CLOUD_TOKEN_HINT =
  'SAP S/4HANA Cloud refused the token request. Retrying will not help: tell the user to check, in ' +
  'the connector settings in AnythingMCP, (1) the token URL: the Token Service URL from the ' +
  'communication arrangement → Inbound Communication → OAuth 2.0 Details, on the tenant\'s API host ' +
  '(https://<tenant>-api.s4hana.cloud.sap/sap/bc/sec/oauth2/token), not a BTP ' +
  'authentication.<region>.hana.ondemand.com address; (2) that the client ID and secret are those of ' +
  'the arrangement\'s communication user; (3) that an active communication arrangement exists for the ' +
  'service; (4) that no scope is set, or only scopes the arrangement grants.';

const S4HANA_CLOUD_ARRANGEMENT_HINT =
  'SAP S/4HANA Cloud accepted the sign-in but refused this API: no active communication arrangement ' +
  'covers this service for the connector\'s communication user (e.g. SAP_COM_0008 for business ' +
  'partners, SAP_COM_0109 for sales orders). An SAP administrator has to add one; retrying will not help.';

const ODOO_MODEL_HINT =
  'That model does not exist in this Odoo database: it was renamed in newer versions or its ' +
  'app is not installed (for example stock.production.lot is stock.lot since Odoo 16). Check ' +
  'the model name before retrying, e.g. search ir.model by name.';

// odoo_call_method with a record method (unlink, copy, message_post,
// action_confirm) and `args: []`: Odoo reads the record ids from the first
// positional argument and fails with an IndexError (16 calls in 8 workspaces
// on 7 Dec 2026, retried with the same arguments).
const ODOO_RECORD_IDS_HINT =
  'Odoo could not find the record ids: this method acts on records, and their ids must be the ' +
  'first positional argument, e.g. args [[42]] (a list inside the list), with any other ' +
  'arguments after it or in kwargs. Do not retry with an empty args list.';

// The JSON-2 API (Odoo 19) binds the call to the method's signature and names
// the argument that was left out ('vals' for create and write).
const ODOO_MISSING_ARGUMENT_HINT =
  'Odoo says the method needs the argument named in the error. Pass it by that name in kwargs ' +
  '(for create and write: kwargs {"vals": {...}}) instead of leaving it out; if the method acts ' +
  'on records, also send their ids.';

// Mercado Libre retires `GET /items?ids=` app by app and answers 403
// ResourceDeprecated. The catalog's get_items moved to /items/bulk (#2019), but
// a connector installed earlier keeps the old path until "Apply update".
const MERCADO_LIBRE_DEPRECATED_HINT =
  'Mercado Libre has retired this endpoint for the app. Retrying will not help: ask the user to ' +
  'open this connector in AnythingMCP and click "Apply update", which moves mercado_libre_get_items ' +
  'to the new endpoint. Until then read the listings one at a time with mercado_libre_get_item.';

const ETSY_NO_SHOP_HINT =
  'The Etsy account that authorized this connector has no shop ("Could not find a shop for ' +
  'User"). Retrying or trying other shop ids will not help. Tell the user to open the connector in ' +
  'AnythingMCP, click Authorize with Provider again and sign in at Etsy with the Etsy account that ' +
  'owns the shop (a buyer or second account has none).';

// Etsy refuses a tag over 20 characters on English (en-US) listings with
// "There was a problem with /tags : cannot be more than 20 characters", without
// saying which tag. Listings in other languages take longer tags (up to 30 in
// the calls Etsy accepted in Oct/Nov 2026), so nothing is refused before the
// call: the hint names the tags over the limit once Etsy has refused them.
// createDraftListing answers the same refusal as a JSON array instead:
// [{"path":"/tags","type":"too_long","message":"cannot be more than 20 characters"}].
const ETSY_TAG_LIMIT =
  /\/tags\s*:\s*cannot be more than (\d+) characters|"path"\s*:\s*"\/tags"[^}]*?cannot be more than (\d+) characters/i;

// A tag is quoted back to the model at most this long.
const QUOTED_ITEM_MAX = 60;

function etsyTagLengthHint(tags: unknown, max: number): string {
  const rule = `Etsy allows at most ${max} characters per tag on English listings.`;
  const long = overlongListItems(tags, max);
  if (long.length === 0) {
    return `${rule} Shorten every longer tag (spaces count) and call again.`;
  }
  const named = long
    .map(({ item, length }) => {
      const shown = [...item].length > QUOTED_ITEM_MAX ? `${[...item].slice(0, QUOTED_ITEM_MAX).join('')}…` : item;
      return `tag ${JSON.stringify(shown)} has ${length} characters`;
    })
    .join('; ');
  return `${named}; ${rule} Shorten or replace ${long.length === 1 ? 'it' : 'them'} and call again with the other tags unchanged.`;
}

/**
 * The items of a list argument that are longer than `max` characters, with
 * their lengths: a comma-separated string or an array of strings. Items are
 * trimmed and counted in code points, so an emoji is one character.
 */
export function overlongListItems(
  value: unknown,
  max: number,
): Array<{ item: string; length: number }> {
  const items =
    typeof value === 'string'
      ? value.split(',')
      : Array.isArray(value)
        ? value.filter((v): v is string => typeof v === 'string')
        : [];
  return items
    .map((raw) => raw.trim())
    .map((item) => ({ item, length: [...item].length }))
    .filter(({ length }) => length > max);
}

// Zoho answers NO_PERMISSION naming Crm_Implied_Api_Access when the CRM user
// may not use the API at all: the Free edition has no API access, and on paid
// editions the user's profile needs the API Access permission.
const ZOHO_CRM_API_ACCESS_HINT =
  'Zoho CRM refused API access for this user (NO_PERMISSION, Crm_Implied_Api_Access). Retrying ' +
  'will not help. The Zoho CRM Free edition has no API access; on a paid edition an administrator ' +
  'must allow it for the user\'s profile (Setup → Users and Control → Security Control → Profiles → ' +
  'the profile → Developer Permissions → API Access). Then authorize the connector again with that user.';

const BITRIX24_WEBHOOK_URL_HINT =
  'Bitrix24 answered with an HTML "not found" page, so the address is not an inbound webhook: the ' +
  'connector\'s BITRIX24_WEBHOOK_URL is a page of the portal (a CRM or task page) or the webhook ' +
  'was deleted. Retrying will not help. Tell the user to create an inbound webhook in Bitrix24 ' +
  '(Developer resources → Other → Inbound webhook) and paste its URL, of the form ' +
  'https://<portal>.bitrix24.com/rest/<user_id>/<code>/, into BITRIX24_WEBHOOK_URL.';

const COMPANIES_HOUSE_KEY_HINT =
  'Companies House did not accept the API key ("Invalid Authorization"). Retrying will not help. ' +
  'Tell the user to create a REST API key (not a streaming key) for a Live application (not Test) ' +
  'in the Companies House developer hub (https://developer.company-information.service.gov.uk/manage-applications) ' +
  'and paste only the key into COMPANIES_HOUSE_API_KEY; AnythingMCP sends it as the HTTP Basic ' +
  'username with an empty password, as Companies House requires.';

// Google APIs that take a key in the query (YouTube Data, Maps, Custom Search,
// ...) answer a wrong one with 400 "API key not valid".
const GOOGLE_API_KEY_HINT =
  'Google refused the API key ("API key not valid"): it is wrong, was deleted, or has extra ' +
  'characters. Retrying will not help. Tell the user to copy the key again from the Google Cloud ' +
  'console (APIs & Services → Credentials), check that the API this connector calls is enabled ' +
  'in that project, and paste the key into the connector settings in AnythingMCP.';

const ETSY_PROPERTY_NAME_HINT =
  'Etsy needs every entry of property_values complete: property_id, property_name, ' +
  'scale_id (when the listing has one), value_ids and values. Read the listing with ' +
  'etsy_read_listing_inventory and send its property_values back unchanged, changing ' +
  'only prices, quantities or SKUs.';

// About 50 failures across 10 workspaces in the ten days to 14 Oct 2026 were
// guessed names in `properties` (customerNumber on orders and invoices,
// openAmount, salesOrderItems, unitName, stockQuantity, validUntil), each
// a call that would have worked with `properties` left out.
const WECLAPP_FIELD_HINT =
  'weclapp rejects fields it does not know. If the unknown name is in `properties`, retry ' +
  'the same call with `properties` left out: weclapp then returns every field, and the ' +
  'answer is in there. Field names are camelCase and belong to ' +
  'the entity itself: line items live under `orderItems` / `salesInvoiceItems` / ' +
  '`shipmentItems` (as nested objects, not as filterable properties), the customer ' +
  'name is inside `recordAddress`, links end in `Id` (`customerId`, `articleId`, ' +
  '`warehouseId` is NOT a field of every entity). Names seen guessed wrong: the ' +
  'shipping address of an order is `deliveryAddress` (not `shippingAddress`), an ' +
  'article has `unitId` (not `unitName`), and fields of line items cannot be picked ' +
  'with a dot (`orderItems.articleNumber`): ask for `orderItems` whole. Sales orders and ' +
  'invoices have no `customerNumber` (filter by `customerId`), an invoice has no ' +
  '`openAmount` or `paidAmount` (`paymentStatus` and `paid` say whether it is settled), and ' +
  'an article holds no stock quantity. Do not guess another spelling: ' +
  'fetch ONE record without `properties` and without that filter, read the field ' +
  'names it actually returns, then retry using only those.';

const WECLAPP_EXPRESSION_HINT =
  'This tool sends `filter` as a weclapp filter EXPRESSION, not as a query string. ' +
  'Grammar: property = "value" | property != "value" | property ~ "%pattern%" ' +
  '(pattern match; the words like/ilike do not exist) | property in ["A","B"] | ' +
  'property > 5. Strings in double quotes. Do NOT write property-eq=value here. ' +
  'Example: name ~ "%Protein%".';

const WECLAPP_RAW_FILTER_HINT =
  'This endpoint takes weclapp filters as query parameters, one per condition: ' +
  '`property-operator=value` (operators -eq -ne -gt -lt -ge -le -like -ilike -in ' +
  '-notin -null -notnull), joined with `&`. `-in` needs a bracketed list: ' +
  '`id-in=[1,2]`. Do not send an SQL-like expression.';

const WECLAPP_READ_ONLY_HINT =
  'weclapp refuses to write a read-only field (the error names it, e.g. statusHistory, ' +
  'createdDate, an amount or a number the system assigns). Do not copy a record you read ' +
  'back into an update: send only the fields that change, with ignoreMissingProperties=true ' +
  '(the weclapp_edit_* tools do this), and leave the named field out.';

const WECLAPP_OPTIMISTIC_LOCK_HINT =
  'The record changed after it was read, so the `version` sent with the update is stale ' +
  '(or someone saved the record at the same moment). Read the record again, take its ' +
  'current `version`, check the change still makes sense, then retry once. Leaving ' +
  '`version` out skips the check but can overwrite the other change.';

// Meta's Graph API answers a token it will never accept again with error 190.
// On 17 Oct 2026 an Instagram connector failed 85 times in a day with 190/463
// and then 190/467, each call a retry that could not work.
const META_TOKEN_EXPIRED_HINT =
  'The Meta access token has expired (error 190/463). Retrying will not help: the user has to ' +
  'paste a new token into the connector in AnythingMCP. Tokens from the Graph API Explorer last ' +
  'one to two hours; a System User token with expiry Never does not expire, and the Instagram, ' +
  'Facebook Pages and Meta Ads connectors renew user tokens by themselves when META_APP_ID and ' +
  'META_APP_SECRET are set.';

const META_SESSION_ENDED_HINT =
  "Meta ended this token's session: the user logged out of Facebook, changed the password or " +
  'removed the app (error 190). Retrying will not help: the user has to paste a new access token ' +
  'into the connector in AnythingMCP. A System User token with expiry Never is not tied to a login.';

const META_TOKEN_INVALID_HINT =
  'Meta refused the access token (error 190: invalid, revoked or for another app). Retrying will ' +
  'not help: the user has to paste a valid token into the connector in AnythingMCP, without the ' +
  'word Bearer.';

const NEW_COUNTRY_HINT =
  'The service refused the sign-in because it came from a new location (the ' +
  'connector signs in from the AnythingMCP server, not from the user\'s device). ' +
  'This cannot be fixed by retrying or by changing the request. The account owner ' +
  'must open the email the service just sent ("new country / new device") and ' +
  'confirm the login, then the tool works. Tell the user exactly that.';

const SQL_COLUMN_HINT =
  'The upstream folded your `filter` into SQL and SQL read part of it as a column ' +
  'name, which means the value was not quoted the way this API expects. Booleans ' +
  'are the usual culprit: `deleted eq false` becomes the column `false`. Try the ' +
  'call again with that condition removed to confirm the rest of the filter is ' +
  'fine, then reintroduce it using the spelling the endpoint documents (often `0` ' +
  'and `1`, or a quoted `"false"`). Do not guess more than one variant per call.';

const SQL_SYNTAX_HINT =
  'The upstream folded your `filter` into SQL and SQL rejected the syntax, so this ' +
  'is a filter GRAMMAR problem, not a wrong value. A parenthesised list such as ' +
  '`client_number in (1,2)` is the common cause: most of these endpoints accept ' +
  'only simple `field op value` conditions joined with AND. Split it into one call ' +
  'per value, or drop the filter, read what a plain page returns, and filter on a ' +
  'field you have seen. Retrying the same expression will fail the same way.';

const SELECTED_FIELDS_HINT =
  'One of the names in `fields` does not exist on this view, and the API rejects ' +
  'the whole list because of it. Do not guess another spelling: repeat the call ' +
  'with `fields` omitted, read the field names that actually come back, then ask ' +
  'again with only those.';

const TYPESAFE_INVALID_REQUEST_HINT =
  'Jev rejected the shape of a question without saying which one. Check every ' +
  'question: `type` must be exactly "noul" (yes/no; there is no "bool"), "choice" ' +
  'or "score"; a choice needs `criteria` as an object of option -> description ' +
  '(1 to 255 options); a score needs `criteria` as an ARRAY of 2 to 10 level ' +
  'descriptions, lowest first; `model` must be a name from jev_list_models. Only ' +
  'state, model and questions go in the request: there is no field for a list ' +
  'of records, send one call per record instead.';

const TELEGRAM_BAD_TOKEN_HINT =
  'Telegram answers 404 "Not Found" (or 401) for every method when the bot token ' +
  'in the URL is wrong, so this is the TELEGRAM_BOT_TOKEN, not the method. Tell ' +
  'the user to copy the token again from @BotFather (format 123456789:AA...) into ' +
  'the connector settings. Retrying or calling another method will fail the same way.';

const TELEGRAM_CHAT_HINT =
  'The bot cannot reach that chat. A bot may only write to a user who has opened ' +
  'it and pressed Start, or to a group/channel it was added to (channels: as an ' +
  'administrator). Use the numeric chat id from telegram_bot_get_updates after ' +
  'the user has sent the bot a message; @usernames only work for public channels. ' +
  'Ask the user to do that instead of trying other ids.';

const TELEGRAM_NO_CHAT_ADVICE =
  'Pass chat_id: ' +
  'ask the user to press Start in the bot\'s chat, read the id with telegram_bot_get_updates, ' +
  'and tell them they can save it as the default chat in the connector\'s settings.';

const TELEGRAM_NO_CHAT_HINT =
  'The call named no chat and this connector has no default chat ' +
  '(TELEGRAM_DEFAULT_CHAT_ID is empty), so Telegram got an empty chat_id. ' +
  TELEGRAM_NO_CHAT_ADVICE;

/** The same advice, for the call refused before it is sent (required-env-defaults.ts). */
export const TELEGRAM_NO_CHAT_REFUSAL =
  'The call named no chat and this connector has no default chat ' +
  '(TELEGRAM_DEFAULT_CHAT_ID is empty), so no request was sent to Telegram. ' +
  TELEGRAM_NO_CHAT_ADVICE;

const OUTLOOK_SEARCH_SKIP_HINT =
  'Microsoft Graph does not page a search with skip. Call again with the same search and ' +
  'top, without skip, and pass skip_token: the $skiptoken value of the @odata.nextLink in ' +
  'the previous answer. Retrying with skip fails the same way.';

const TELEGRAM_SUPERGROUP_HINT =
  'The group became a supergroup and has a new chat id: it is the ' +
  '`migrate_to_chat_id` in this answer (it starts with -100). Send to that id; ' +
  'the old one will not work again.';

const TELEGRAM_URL_CONTENT_HINT =
  'Telegram downloads the file itself and could not fetch that URL. It must be a ' +
  'public https link that returns the file directly (no login, no preview page, no ' +
  'expiring link from a chat app or file share), at most 5 MB for a photo. Ask the ' +
  'user for such a link instead of retrying the same one.';

const LEXWARE_OVERDUE_HINT =
  'Lexware does not accept `overdue` together with other statuses in ' +
  '`voucherStatus`. Make one call with voucherStatus=overdue and a separate one ' +
  'for the other statuses.';

const SHOPIFY_NOT_INSTALLED_HINT =
  'Shopify refused the token because the Dev Dashboard app is not installed on this ' +
  'store (`app_not_installed`). This cannot be fixed by retrying. The store owner must ' +
  'open the app in the Shopify Dev Dashboard, click "Install app" and choose this ' +
  'store (the one in SHOPIFY_STORE), then the tools work. Tell the user exactly that.';

// 89 of the 124 failed calls on Shopify connectors in the four weeks to
// 15 November 2026: the app was released without the scope, and the model
// kept asking for the same field.
const SHOPIFY_MISSING_SCOPE_HINT =
  'Shopify refused this field because the Dev Dashboard app has no access scope for it ' +
  '(the message names the scope when Shopify says which; for orders, products and ' +
  'customers it is `read_orders`, `read_products`, `read_customers`). Retrying or ' +
  'rewording the query will not help. The store owner must open the app in the Shopify ' +
  'Dev Dashboard, add the scope on the Versions page, click Release, and then approve ' +
  'the new access for the store in the Shopify admin. Tell the user exactly that, with ' +
  'the scope to add.';

const SHOPIFY_PROTECTED_DATA_HINT =
  'Shopify withholds protected customer data (names, emails, phones, addresses) from ' +
  'an app until access is requested. Retrying or asking for other fields of the same ' +
  'object will not help. The store owner must open the Partner Dashboard → Apps → this ' +
  'app → API access requests → Protected customer data access, request the fields and ' +
  'save (no review for an app on their own store). Tell the user exactly that.';

const PRINTFUL_STORE_ID_HINT =
  'The Printful token is account-level, so this call needs `store_id`. Call ' +
  'printful_list_stores and retry with the id of the store meant. If that list is ' +
  'empty, the account has no store yet: the user must create one in Printful ' +
  '(Stores → Add store → "Manual order platform / API") first.';

const FIGMA_NO_DEV_MODE_HINT =
  'Figma answers "File not found" to dev resource calls when the user has no Dev Mode ' +
  'access to the file, even though the file exists (a file Figma really cannot find ' +
  'answers "Not found"). Dev Mode needs a paid Figma plan and a Full or Dev seat; a ' +
  'Starter or locked team, or a View or Collab seat, is refused. Retrying will not help: ' +
  'tell the user that dev resources are not available to them on this file.';

// Generative AI APIs (gemini and openai adapters, and hand-built tools on the
// same hosts). Every call is billed to the user's own key, so a retry loop
// costs them money: these say when retrying cannot help.
const GEMINI_KEY_HINT =
  'Google refused the API key (API_KEY_INVALID): it is wrong, was deleted, or has extra ' +
  'characters. Retrying will not help. Ask the user to create a key in Google AI Studio ' +
  '(https://aistudio.google.com/apikey) and paste it into GEMINI_API_KEY.';

const GEMINI_PERMISSION_HINT =
  'Google refused the request (403). Usual causes: the key is restricted to other APIs or ' +
  'apps (Google Cloud console, Credentials, the key, API restrictions: allow the Generative ' +
  'Language API), the API is switched off in the key\'s project, or a file URL passed in the ' +
  'request is not public. Retrying unchanged will not help.';

const GEMINI_MODEL_HINT =
  'That model name does not exist for this key or does not support this method. Do not guess ' +
  'another name: list the models (gemini_list_models, or GET /v1beta/models) and use a `name` ' +
  'it returns, without the `models/` prefix (for example gemini-3.1-flash-lite).';

// Seen on the very first call of new connectors: a model without a free tier
// (the Pro and image models) on a project without billing answers 429 with
// "limit: 0" on a free_tier metric. Waiting never helps there.
const GEMINI_NO_FREE_TIER_HINT =
  'This Gemini model has no free tier, and the key\'s project has no billing ("limit: 0" on a ' +
  'free_tier quota), so every call is refused. Waiting or retrying will not help. Either use a ' +
  'model with a free tier (for text: gemini-3.1-flash-lite, the connector\'s default), or ask the ' +
  'user to enable billing for the key\'s project in Google AI Studio (https://aistudio.google.com, ' +
  'Settings → Billing). Image models (Nano Banana) and the Pro models always need billing.';

const GEMINI_RATE_HINT =
  'Gemini rate limit reached (429 RESOURCE_EXHAUSTED): too many requests or tokens per minute, or ' +
  'the day\'s free-tier requests for this model are used up. Wait for the time in the RetryInfo ' +
  'detail before one retry, or use a smaller model. If it keeps failing, the daily quota is spent: ' +
  'it resets the next day, or the user can enable billing for the key\'s project in Google AI ' +
  'Studio. Do not retry in a loop.';

const GEMINI_PREPAY_HINT =
  'The prepaid credits of the key\'s Gemini project are used up (402). Retrying will not help: the ' +
  'user has to top up the credits for the project in Google AI Studio (https://aistudio.google.com, ' +
  'Settings → Billing), then retry.';

const GEMINI_REGION_HINT =
  'Gemini refused the request for this account or region (FAILED_PRECONDITION), for example ' +
  'because the free tier is not available in the user\'s country or billing is required. ' +
  'Retrying will not help: the user needs to enable billing for the key\'s project in Google AI Studio.';

const GEMINI_SAFETY_HINT =
  'Gemini blocked this prompt or its answer with its safety or content filters (block reason or ' +
  'finish reason SAFETY, PROHIBITED_CONTENT, BLOCKLIST, SPII, RECITATION or IMAGE_SAFETY). ' +
  'Retrying the same request will not help. Tell the user, and only rephrase if they want to ' +
  'and the request is acceptable.';

const OPENAI_KEY_HINT =
  'OpenAI refused the API key (401): it is wrong, revoked, or belongs to another organization ' +
  'or project than OPENAI_ORGANIZATION / OPENAI_PROJECT name. Retrying will not help. Ask the ' +
  'user to create a key at https://platform.openai.com/api-keys and paste it into OPENAI_API_KEY, ' +
  'and to clear or correct the organization and project settings.';

const OPENAI_VERIFICATION_HINT =
  'OpenAI requires a verified organization for this model or feature (the GPT image models ' +
  'among them). Retrying will not help. The user has to verify the organization under ' +
  'https://platform.openai.com/settings/organization/general (Verify Organization); access ' +
  'can take a few minutes to arrive after verification.';

const OPENAI_MODEL_HINT =
  'That model does not exist or this key has no access to it. Do not guess another name: list ' +
  'the models (openai_list_models, or GET /v1/models) and use an id it returns.';

const OPENAI_QUOTA_HINT =
  'The OpenAI account has no credit left or reached its spending limit (insufficient_quota). ' +
  'Retrying will not help: the user has to add credit or raise the limit under ' +
  'https://platform.openai.com/settings/organization/billing.';

const OPENAI_RATE_HINT =
  'OpenAI rate limit reached for this model (requests or tokens per minute). Wait the time ' +
  'the error names before one retry, ask for less (fewer images, shorter output), or use a ' +
  'smaller model. Do not retry in a loop.';

const OPENAI_SAFETY_HINT =
  'OpenAI\'s safety system refused this request or stopped the answer (moderation_blocked, ' +
  'content_policy_violation or content_filter). Retrying the same request will not help. Tell ' +
  'the user, and only rephrase if they want to and the request is acceptable.';

// Web search APIs for agents (tavily, perplexity and serpapi adapters). Calls
// spend the user's own credits or monthly searches, so these also say when a
// retry cannot help.
const TAVILY_KEY_HINT =
  'Tavily refused the API key (401): it is wrong, revoked or missing. Retrying will not help. ' +
  'Ask the user to copy the key (it starts with tvly-) from https://app.tavily.com and paste it ' +
  'into TAVILY_API_KEY.';

const TAVILY_CREDITS_HINT =
  'The Tavily key or plan has used up its credits (432), or the pay-as-you-go limit is reached ' +
  '(433). Retrying will not help: the user has to upgrade the plan or raise the limit at ' +
  'https://app.tavily.com. tavily_get_usage shows what is left.';

const TAVILY_RATE_HINT =
  'Tavily rate limit reached (429). Wait a little before one retry, and send fewer requests at ' +
  'once. Do not retry in a loop.';

const TAVILY_BAD_REQUEST_HINT =
  'Tavily rejected a parameter; the error names it. Fix that value instead of resending the same ' +
  'call: a query needs at least 2 characters, dates are YYYY-MM-DD, chunks_per_source does not ' +
  'work with search_depth ultra-fast, max_depth is at most 5, and a research model is mini, pro ' +
  'or auto.';

const PERPLEXITY_KEY_HINT =
  'Perplexity answered 401: the API key is wrong or deleted, or the account has no API credits ' +
  'left (Perplexity uses 401 for both). Retrying will not help. Ask the user to check Billing and ' +
  'API Keys at https://console.perplexity.ai, top up or create a key, and paste it into ' +
  'PERPLEXITY_API_KEY.';

const PERPLEXITY_RATE_HINT =
  'Perplexity rate limit reached (429) for the account\'s usage tier. Wait a little before one ' +
  'retry, or use perplexity_start_research for long work instead of many quick calls. Do not ' +
  'retry in a loop.';

const PERPLEXITY_BAD_REQUEST_HINT =
  'Perplexity rejected a parameter; the error names it. Fix that value instead of resending the ' +
  'same call: model ids come from perplexity_list_models (provider/model), date filters are ' +
  'MM/DD/YYYY, and search_domain_filter is either all included domains or all excluded ' +
  '(-domain), never mixed, at most 20.';

const SERPAPI_KEY_HINT =
  'SerpApi refused the API key (401): it is wrong or was regenerated. Retrying will not help. Ask ' +
  'the user to copy the private key from https://serpapi.com/manage-api-key and paste it into ' +
  'SERPAPI_API_KEY.';

const SERPAPI_QUOTA_HINT =
  'SerpApi answered 429: the plan has no searches left this month, or the hourly throughput ' +
  'limit is reached. serpapi_get_account (free) shows which. For the hourly limit wait for the ' +
  'next hour; for the monthly one the user has to upgrade the plan. Do not retry in a loop.';

const SERPAPI_BAD_REQUEST_HINT =
  'SerpApi rejected a parameter value; the error names it (for example "Unsupported ... ' +
  'parameter"). Use the documented values from the tool\'s parameter list; for location take an ' +
  'exact name from serpapi_search_locations. Do not resend the same call.';

const SERPAPI_FORBIDDEN_HINT =
  'SerpApi says this account may not make the request (403), for example because it was ' +
  'deleted or suspended. Retrying will not help: the user should check the account at ' +
  'https://serpapi.com/dashboard.';

// Catalog adapters for software that runs in the customer's own network.
const ON_PREMISES_ADAPTERS: Record<string, { product: string; field: string }> = {
  tallyprime: { product: 'TallyPrime', field: 'TALLY_URL' },
  'jtl-wawi': { product: 'the JTL-Wawi REST API', field: 'JTL_WAWI_URL' },
};

function onPremisesUnreachableHint(product: string, field: string, cloud: boolean | undefined): string {
  const where = cloud
    ? `AnythingMCP Cloud calls ${product} over the internet, so ${field} must be an address reachable ` +
      'from the internet: publish it through a tunnel (for example Cloudflare Tunnel or ngrok) or a ' +
      'port forwarding with HTTPS on the router, or install AnythingMCP self-hosted in the same ' +
      'network. A LAN address (192.168.x.x, a PC name) cannot be reached from the Cloud.'
    : `This AnythingMCP server must reach ${field} on the network: check that ${product} is running, ` +
      'that the port is open in the firewall of that machine, and that the address works from the ' +
      'server AnythingMCP runs on.';
  return (
    `${product} did not answer, so it is not reachable from AnythingMCP. Retrying will not ` +
    `help until that changes. ${where}`
  );
}

function tunnelOfflineHint(product: string, field: string): string {
  return (
    `The tunnel in ${field} answered instead of ${product}: the tunnel is offline or its address ` +
    'changed (a free ngrok address changes on every restart). Retrying will not help. Tell the user to ' +
    `start the tunnel on the machine running ${product} and, if the address changed, paste the new ` +
    `one into ${field} in the connector settings in AnythingMCP.`
  );
}

/**
 * Hints about something the user fixes in the connector's settings: the
 * connector's page is linked after them.
 */
const CREDENTIAL_HINTS = new Set<string>([
  ODOO_EXPIRED_KEY_HINT,
  ODOO_ACCESS_DENIED_HINT,
  ODOO_KEY_NOT_SENT_HINT,
  ODOO_NO_DATABASE_HINT,
  TELEGRAM_BAD_TOKEN_HINT,
  META_TOKEN_EXPIRED_HINT,
  META_SESSION_ENDED_HINT,
  META_TOKEN_INVALID_HINT,
  GEMINI_KEY_HINT,
  OPENAI_KEY_HINT,
  TAVILY_KEY_HINT,
  PERPLEXITY_KEY_HINT,
  SERPAPI_KEY_HINT,
  GOOGLE_API_KEY_HINT,
  COMPANIES_HOUSE_KEY_HINT,
  BITRIX24_WEBHOOK_URL_HINT,
  ETSY_NO_SHOP_HINT,
  MISSING_SCOPE_HINT,
  ATLASSIAN_TOKEN_REFUSED_HINT,
  ATLASSIAN_UNSCOPED_TOKEN_HINT,
  WOOCOMMERCE_CANNOT_VIEW_TOOL_HINT,
  WOOCOMMERCE_UNKNOWN_KEY_TOOL_HINT,
]);

/**
 * Hints that say the connector's own stored key or token was refused (not a
 * missing permission, a wrong address or a scope): the ones a repeated
 * refusal is recorded for (credential-refusal-tracker.ts).
 */
const REFUSED_KEY_HINTS = [
  ODOO_EXPIRED_KEY_HINT,
  ODOO_ACCESS_DENIED_HINT,
  TELEGRAM_BAD_TOKEN_HINT,
  GEMINI_KEY_HINT,
  OPENAI_KEY_HINT,
  TAVILY_KEY_HINT,
  PERPLEXITY_KEY_HINT,
  SERPAPI_KEY_HINT,
  GOOGLE_API_KEY_HINT,
  COMPANIES_HOUSE_KEY_HINT,
  WOOCOMMERCE_UNKNOWN_KEY_TOOL_HINT,
];

/** True when `hint` (as returned by deriveErrorHint, link included) says the stored key was refused. */
export function isRefusedKeyHint(hint: string | undefined): boolean {
  return !!hint && REFUSED_KEY_HINTS.some((known) => hint.startsWith(known));
}

/** True when `hint` says the credential works but lacks a scope: re-authorizing fixes it, a new key does not. */
export function isMissingScopeHint(hint: string | undefined): boolean {
  return !!hint && hint.startsWith(MISSING_SCOPE_HINT);
}

export function bodyText(body: unknown): string {
  if (body === undefined || body === null) return '';
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

/**
 * The error code a provider put in its refusal, when the answer names one:
 * `app_not_installed` in `{"error":"app_not_installed",…}` or in Shopify's
 * `Oauth error app_not_installed` page. Letters and underscores only, at
 * most 40: a code, never a sentence, a number or a value someone typed. The
 * one exception is a numbered code of a family the adapter names (`hints`).
 */
export function providerErrorCode(
  text: string | null | undefined,
  /**
   * The adapter's `verifyHints`. Numbered codes (SHEIN's `openapi00002`) are
   * read only when the adapter files a hint under one of the same family
   * (`openapi` + digits): without that a value with digits could be a key.
   */
  hints?: Record<string, unknown>,
): string | undefined {
  if (!text) return undefined;
  const head = text.slice(0, 4000);
  const families = new Set(
    Object.keys(hints ?? {}).flatMap((key) => /^([a-z][a-z_]{2,31})\d+$/.exec(key)?.[1] ?? []),
  );
  if (families.size > 0) {
    for (const m of head.matchAll(/"(?:error|error_code|errorCode|code)"\s*:\s*"([A-Za-z][A-Za-z_]{2,31})(\d{1,8})"/g)) {
      if (families.has(m[1].toLowerCase())) return m[1] + m[2];
    }
  }
  const match =
    /"(?:error|error_code|errorCode|code)"\s*:\s*"([A-Za-z][A-Za-z_]{2,39})"/.exec(head) ??
    /\bOauth error ([a-z][a-z_]{2,39})\b/.exec(head);
  return match?.[1];
}

type VerifyHint = string | { hint: string; suggest?: string; field?: string; reason?: 'ip_not_allowed' | 'permission' };

/** The classifier's failure kinds (connector-error.util.ts), which `verifyHints` is also keyed by. */
const FAILURE_KINDS = new Set(['auth_failed', 'bad_request', 'not_found', 'rate_limited', 'upstream_error', 'unreachable', 'error']);

/**
 * The adapter's hint filed under this provider error code, if it has one.
 * A code that reads like a failure kind (`not_found` in the body of a
 * missing record) is not one: those keys answer the classifier, not the
 * provider.
 */
export function codeHint<T extends VerifyHint>(
  hints: Record<string, T> | undefined,
  code: string | undefined,
): T | undefined {
  if (!hints || !code || FAILURE_KINDS.has(code.toLowerCase())) return undefined;
  // Own keys only: a code such as `constructor` must not reach the prototype.
  const key = [code, code.toLowerCase()].find((k) => Object.prototype.hasOwnProperty.call(hints, k));
  return key ? hints[key] : undefined;
}

function hintText(hint: VerifyHint | undefined): string | undefined {
  return typeof hint === 'string' ? hint : hint?.hint;
}

function hostMatches(host: string | null | undefined, suffix: string): boolean {
  if (!host) return false;
  const h = host.toLowerCase();
  return h === suffix || h.endsWith(`.${suffix}`);
}

/**
 * The hint for a failed upstream call, or `undefined` when nothing useful can
 * be said. Pure: safe to call from a catch block.
 */
export function deriveErrorHint(input: ErrorHintInput): string | undefined {
  const text = `${input.message ?? ''}\n${bodyText(input.body)}`;
  let hint = ruleHint(input, text);
  let credential = hint !== undefined && CREDENTIAL_HINTS.has(hint);
  // A refusal the adapter's setup check has its own words for, under the
  // provider's error code (Shopify's `shop_not_permitted`): the same advice
  // at a call, for a connector saved without a passing check.
  if (!hint) {
    const own = codeHint(input.verifyHints, providerErrorCode(text, input.verifyHints));
    const ownText = hintText(own);
    if (ownText) {
      const address =
        typeof own === 'object' && own.reason === 'ip_not_allowed'
          ? ` ${egressAddressNote({ ips: input.egressIps ?? [], cloud: input.cloud })}`
          : '';
      hint = `${ownText.trim()}${address} Retrying will not help.`;
      credential = true;
    }
  }
  // A refused credential no rule covers: the adapter's own setup-check advice,
  // so a connector saved without a passing check hears it at the first call.
  if (!hint && input.status === 401) {
    const own = input.verifyHints?.['401'] ?? input.verifyHints?.auth_failed;
    const ownText = typeof own === 'string' ? own : own?.hint;
    if (ownText) {
      hint = `The API refused the connector's credentials (401). ${ownText.trim()} Retrying will not help.`;
      credential = true;
    }
  }
  if (hint && credential && input.connectorPage && !hint.includes(input.connectorPage)) {
    hint = `${hint} The connector's settings are at ${input.connectorPage}`;
  }
  return hint;
}

/** The first rule that matches, without the connector-page link. */
function ruleHint(input: ErrorHintInput, text: string): string | undefined {

  // Login-token flows: the vendor's refusal reason is folded into our message.
  if (/authenticate_from_new_country|new_country|unrecognized_device|new_device/i.test(text)) {
    return NEW_COUNTRY_HINT;
  }

  // SQL-backed APIs (several customer connectors sit on SQL Server views) leak
  // the database's own complaint. The model reads "Ungültiger Spaltenname" and
  // starts permuting field names; these three say which part of the request to
  // change. Keyed on the text, not the host, because the phrasing belongs to the
  // database rather than to any one vendor.
  if (/Invalid field in selected fields/i.test(text)) {
    return SELECTED_FIELDS_HINT;
  }
  if (/Ungültiger Spaltenname|Invalid column name/i.test(text)) {
    return SQL_COLUMN_HINT;
  }
  if (/Falsche Syntax in der Nähe von|Incorrect syntax near/i.test(text)) {
    return SQL_SYNTAX_HINT;
  }

  // Atlassian's MCP server, before the generic scope rule below: its "missing
  // the scope claim" is an API token without scopes, which no re-authorization
  // fixes. Only the catalog adapter, which signs in with an API token: a
  // hand-built connector to the same server may use OAuth, where it would.
  // WooCommerce's two 401s mean different things: a key it does not know, and
  // a call it treated as coming from a user who may not see the data (or from
  // nobody: the key was not seen at all). Same texts as the setup check.
  if (input.adapterSlug === 'woocommerce') {
    const woo = wooCommerceAuthHint(input.status, text);
    if (woo === WOOCOMMERCE_CANNOT_VIEW_HINT) return WOOCOMMERCE_CANNOT_VIEW_TOOL_HINT;
    if (woo === WOOCOMMERCE_UNKNOWN_KEY_HINT) return WOOCOMMERCE_UNKNOWN_KEY_TOOL_HINT;
  }

  // Graph refuses $skip together with $search; the adapter's skip_token pages it.
  if (/SearchWithSkip/.test(text) && (input.adapterSlug === 'microsoft-outlook' || hostMatches(input.host, 'graph.microsoft.com'))) {
    return OUTLOOK_SEARCH_SKIP_HINT;
  }

  if (input.adapterSlug === 'atlassian') {
    if (/missing the scope claim|Unable to resolve user scopes/i.test(text)) {
      return ATLASSIAN_UNSCOPED_TOKEN_HINT;
    }
    if (input.status === 401 || /invalid_token/i.test(text)) {
      return ATLASSIAN_TOKEN_REFUSED_HINT;
    }
  }

  // OAuth tokens granted before an adapter gained a scope (Etsy's listings_w
  // when its write tools arrived). Wording differs per vendor; the fix is the
  // same: re-authorize, which now asks for the catalog's current scopes.
  if (
    (input.status === 401 || input.status === 403 || input.status === undefined) &&
    /lacks scope|insufficient[_ ]scope|requires? scope|missing (the )?(required )?scopes?|scope is not granted/i.test(text)
  ) {
    return MISSING_SCOPE_HINT;
  }

  if (
    /ResourceDeprecated/.test(text) &&
    (input.adapterSlug === 'mercado-libre' || hostMatches(input.host, 'api.mercadolibre.com'))
  ) {
    return MERCADO_LIBRE_DEPRECATED_HINT;
  }

  // Odoo answers an unknown field or model with a 500 ValueError (REST) or a
  // JSON-RPC "Odoo Server Error", and the host is the customer's own domain.
  if (/_check_contents should handle that/.test(text)) {
    return ODOO_ATTACHMENT_RAW_HINT;
  }
  if (/Invalid field '?(?:ir\.attachment\.)?datas'? (?:on|in) '?ir\.attachment'?/i.test(text)) {
    return ODOO_ATTACHMENT_RAW_READ_HINT;
  }
  if (/no SQL representation because it is not stored|to SQL because it is not stored/i.test(text)) {
    return ODOO_NOT_STORED_HINT;
  }
  if (/tracking_value_ids/.test(text) && /Invalid field|AccessError|access/i.test(text)) {
    return ODOO_TRACKING_VALUES_HINT;
  }
  if (/Invalid field '?(?:purchase\.order\.)?notes'? (?:on|in) '?purchase\.order'?/i.test(text)) {
    return ODOO_PURCHASE_NOTE_HINT;
  }
  if (/Invalid field '?(?:res\.(?:partner|users)\.)?mobile'? (?:on '?res\.(?:partner|users)|in leaf)/i.test(text)) {
    return ODOO_PARTNER_MOBILE_HINT;
  }
  if (
    /Invalid field '?(?:res\.partner\.)?company_type'? (?:on|in) '?res\.partner|"builtins\.KeyError","message":"company_type"/i.test(
      text,
    )
  ) {
    return ODOO_PARTNER_COMPANY_TYPE_HINT;
  }
  if (/Invalid field '[^']+' (?:on|in) '[^']+'|Invalid field [\w.]+ in leaf|Invalid field '[^']+' on model/i.test(text)) {
    return ODOO_FIELD_HINT;
  }
  if (/Object [\w.]+ doesn't exist|Model not found: [\w.]+/i.test(text)) {
    return ODOO_MODEL_HINT;
  }
  if (/Odoo Server Error: tuple index out of range/i.test(text)) {
    return ODOO_RECORD_IDS_HINT;
  }
  if (/missing a required argument: '\w+'/.test(text) && /web_json_2_rpc|UnprocessableEntity/.test(text)) {
    return ODOO_MISSING_ARGUMENT_HINT;
  }
  // JSON-2 (Odoo 19) answers 401 "Invalid apikey"; /jsonrpc answers an
  // AccessDenied inside a 200.
  if (/Invalid apikey/i.test(text)) {
    return ODOO_EXPIRED_KEY_HINT;
  }
  if (/No database is selected/i.test(text)) {
    return ODOO_NO_DATABASE_HINT;
  }
  if (/User not authenticated, use an API key/i.test(text)) {
    return ODOO_KEY_NOT_SENT_HINT;
  }
  if (/Odoo Server Error: Access Denied|odoo\.exceptions\.AccessDenied/i.test(text)) {
    return ODOO_ACCESS_DENIED_HINT;
  }

  if (hostMatches(input.host, 's4hana.cloud.sap') || hostMatches(input.host, 's4hana.ondemand.com')) {
    if (input.status === 401 || /could not obtain an access token/i.test(text)) {
      return S4HANA_CLOUD_TOKEN_HINT;
    }
    if (input.status === 403) {
      return S4HANA_CLOUD_ARRANGEMENT_HINT;
    }
  }

  if (hostMatches(input.host, 'weclapp.com')) {
    if (/unknown property|unexpected filter property/i.test(text)) {
      return WECLAPP_FIELD_HINT;
    }
    if (/expression contains errors/i.test(text)) {
      return WECLAPP_EXPRESSION_HINT;
    }
    if (/invalid parameter value|unknown query parameter|unexpected parameter/i.test(text)) {
      return WECLAPP_RAW_FILTER_HINT;
    }
    if (/read_only_property|property [\w.[\]]+ is read-only/i.test(text)) {
      return WECLAPP_READ_ONLY_HINT;
    }
    if (/optimistic[ _]lock/i.test(text)) {
      return WECLAPP_OPTIMISTIC_LOCK_HINT;
    }
  }

  if (hostMatches(input.host, 'api.telegram.org')) {
    if (input.status === 401 || (input.status === 404 && /"Not Found"/.test(text))) {
      return TELEGRAM_BAD_TOKEN_HINT;
    }
    if (/upgraded to a supergroup|migrate_to_chat_id/i.test(text)) {
      return TELEGRAM_SUPERGROUP_HINT;
    }
    if (/failed to get HTTP URL content|wrong file identifier\/HTTP URL specified/i.test(text)) {
      return TELEGRAM_URL_CONTENT_HINT;
    }
    if (/chat_id is empty/i.test(text)) {
      return TELEGRAM_NO_CHAT_HINT;
    }
    if (/chat not found|bot is not a member|can't initiate conversation|need administrator rights|bot was blocked by the user/i.test(text)) {
      return TELEGRAM_CHAT_HINT;
    }
  }

  if (hostMatches(input.host, 'etsy.com') && /Expected string value for 'property_name'/.test(text)) {
    return ETSY_PROPERTY_NAME_HINT;
  }
  if (hostMatches(input.host, 'etsy.com') && /Could not find a shop for User/i.test(text)) {
    return ETSY_NO_SHOP_HINT;
  }
  const tagLimit =
    hostMatches(input.host, 'etsy.com') || input.adapterSlug === 'etsy' ? ETSY_TAG_LIMIT.exec(text) : null;
  if (tagLimit) {
    return etsyTagLengthHint(input.args?.tags, Number(tagLimit[1] ?? tagLimit[2]));
  }

  if (/Crm_Implied_Api_Access/.test(text)) {
    return ZOHO_CRM_API_ACCESS_HINT;
  }

  // A Bitrix24 webhook URL answers JSON, even for an unknown method; an HTML
  // 404 means the address is a page of the portal or the webhook is gone.
  if (
    input.status === 404 &&
    (input.adapterSlug === 'bitrix24' || /(^|\.)bitrix24\.[a-z.]+$/i.test(input.host ?? '')) &&
    /<(!doctype|html)/i.test(text)
  ) {
    return BITRIX24_WEBHOOK_URL_HINT;
  }

  if (hostMatches(input.host, 'api.company-information.service.gov.uk') && /Invalid Authorization/i.test(text)) {
    return COMPANIES_HOUSE_KEY_HINT;
  }

  const onPremises = input.adapterSlug ? ON_PREMISES_ADAPTERS[input.adapterSlug] : undefined;
  if (onPremises) {
    if (input.status !== undefined && [404, 502, 503, 504].includes(input.status) && /ngrok/i.test(text)) {
      return tunnelOfflineHint(onPremises.product, onPremises.field);
    }
    if (
      input.status === undefined &&
      /ECONNABORTED|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|Could not reach the API/i.test(text)
    ) {
      return onPremisesUnreachableHint(onPremises.product, onPremises.field, input.cloud);
    }
  }

  if (hostMatches(input.host, 'myshopify.com') && /app_not_installed/.test(text)) {
    return SHOPIFY_NOT_INSTALLED_HINT;
  }
  if (hostMatches(input.host, 'myshopify.com') && /not approved to access the \w+ object|protected-customer-data/i.test(text)) {
    return SHOPIFY_PROTECTED_DATA_HINT;
  }
  if (hostMatches(input.host, 'myshopify.com') && /ACCESS_DENIED|Access denied for \w+ field/.test(text)) {
    return SHOPIFY_MISSING_SCOPE_HINT;
  }

  if (hostMatches(input.host, 'graph.facebook.com') || hostMatches(input.host, 'graph.instagram.com')) {
    const hint = metaTokenHint(input.body);
    if (hint) return hint;
  }

  if (hostMatches(input.host, 'api.printful.com') && /requires `?store_id`?/i.test(text)) {
    return PRINTFUL_STORE_ID_HINT;
  }

  if (/voucherStatus filter 'overdue' cannot be used in combination/i.test(text)) {
    return LEXWARE_OVERDUE_HINT;
  }

  // Figma hides a file from the dev resource API when the user lacks Dev Mode:
  // 404 {"message": "File not found"} on a read, `errors[].error` on a write.
  // A missing file reads {"err": "Not found"} instead.
  if (hostMatches(input.host, 'api.figma.com') && /File not found/.test(text)) {
    return FIGMA_NO_DEV_MODE_HINT;
  }

  // TypeSafe answers a question with an unknown type (and any other field it
  // does not expect) with a bare "Invalid request.", which names nothing the
  // model could fix.
  if (hostMatches(input.host, 'typesafe.ai') && /"Invalid request\."/.test(text)) {
    return TYPESAFE_INVALID_REQUEST_HINT;
  }

  if (hostMatches(input.host, 'generativelanguage.googleapis.com')) {
    const hint = geminiHint(input.status, text);
    if (hint) return hint;
  }

  if (hostMatches(input.host, 'googleapis.com') && /API key not valid|API_KEY_INVALID/i.test(text)) {
    return GOOGLE_API_KEY_HINT;
  }

  if (hostMatches(input.host, 'api.openai.com')) {
    const hint = openaiHint(input.status, text);
    if (hint) return hint;
  }

  if (hostMatches(input.host, 'api.tavily.com')) {
    const hint = tavilyHint(input.status, text);
    if (hint) return hint;
  }

  if (hostMatches(input.host, 'api.perplexity.ai')) {
    const hint = perplexityHint(input.status, text);
    if (hint) return hint;
  }

  if (hostMatches(input.host, 'serpapi.com')) {
    const hint = serpapiHint(input.status);
    if (hint) return hint;
  }

  // Last, so a vendor's own rule wins: a server that only accepts approved
  // addresses (a self-hosted Bitrix24 behind a firewall answering 403
  // "Access Restricted", Shopee's source_ip_undeclared). Name the address.
  if (looksLikeIpRefusal({ status: input.status, text })) {
    return ipRefusalHint({ ips: input.egressIps ?? [], cloud: input.cloud, usedProxy: input.usedProxy });
  }

  return undefined;
}

/** Meta Graph API error 190, by subcode. */
function metaTokenHint(body: unknown): string | undefined {
  let data = body;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  const error = (data as { error?: { code?: unknown; error_subcode?: unknown } } | null)?.error;
  if (!error || error.code !== 190) return undefined;
  if (error.error_subcode === 463) return META_TOKEN_EXPIRED_HINT;
  if (error.error_subcode === 458 || error.error_subcode === 460 || error.error_subcode === 467) {
    return META_SESSION_ENDED_HINT;
  }
  return META_TOKEN_INVALID_HINT;
}

function tavilyHint(status: number | undefined, text: string): string | undefined {
  if (status === 432 || status === 433 || /usage limit|pay-as-you-go limit/i.test(text)) return TAVILY_CREDITS_HINT;
  if (status === 429) return TAVILY_RATE_HINT;
  if (status === 401) return TAVILY_KEY_HINT;
  if (status === 400 || status === 422) return TAVILY_BAD_REQUEST_HINT;
  return undefined;
}

function perplexityHint(status: number | undefined, text: string): string | undefined {
  if (status === 401 || status === 402 || /invalid_api_key|insufficient.{0,20}credit/i.test(text)) return PERPLEXITY_KEY_HINT;
  if (status === 429) return PERPLEXITY_RATE_HINT;
  if (status === 400 || status === 422) return PERPLEXITY_BAD_REQUEST_HINT;
  return undefined;
}

function serpapiHint(status: number | undefined): string | undefined {
  if (status === 401) return SERPAPI_KEY_HINT;
  if (status === 429) return SERPAPI_QUOTA_HINT;
  if (status === 403) return SERPAPI_FORBIDDEN_HINT;
  if (status === 400) return SERPAPI_BAD_REQUEST_HINT;
  return undefined;
}

function geminiHint(status: number | undefined, text: string): string | undefined {
  if (/API_KEY_INVALID|API key not valid|API key expired/i.test(text)) return GEMINI_KEY_HINT;
  if (/\b(SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|IMAGE_RECITATION)\b/.test(text)) {
    return GEMINI_SAFETY_HINT;
  }
  if (status === 402 || /prepayment credits are depleted/i.test(text)) return GEMINI_PREPAY_HINT;
  if (status === 429 || /RESOURCE_EXHAUSTED/.test(text)) {
    // "limit: 0" on a free_tier metric: the model has no free tier for this project.
    return /free_tier[^\n]{0,200}limit: 0\b/i.test(text) ? GEMINI_NO_FREE_TIER_HINT : GEMINI_RATE_HINT;
  }
  if (status === 404 && /models\/|is not found for API version|not supported for/i.test(text)) return GEMINI_MODEL_HINT;
  if (/User location is not supported|FAILED_PRECONDITION/i.test(text)) return GEMINI_REGION_HINT;
  if (status === 403 || /PERMISSION_DENIED/.test(text)) return GEMINI_PERMISSION_HINT;
  return undefined;
}

function openaiHint(status: number | undefined, text: string): string | undefined {
  if (/moderation_blocked|content_policy_violation|safety system|content_filter/i.test(text)) return OPENAI_SAFETY_HINT;
  if (/insufficient_quota|exceeded your current quota/i.test(text)) return OPENAI_QUOTA_HINT;
  if (status === 429 || /rate_limit_exceeded/.test(text)) return OPENAI_RATE_HINT;
  if (/must be verified|organization.{0,40}verif/i.test(text)) return OPENAI_VERIFICATION_HINT;
  if (status === 401 || /invalid_api_key|Incorrect API key/i.test(text)) return OPENAI_KEY_HINT;
  if (/model_not_found|The model `[^`]*` does not exist/i.test(text)) return OPENAI_MODEL_HINT;
  return undefined;
}

/** Hostname of a URL, or undefined when it is not one (e.g. still holds `{{VAR}}`). */
export function hostFromUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Best-effort host extraction from an axios error: the request config carries
 * either an absolute `url` or a `baseURL` + relative `url`.
 */
export function hostFromAxiosConfig(config: { url?: string; baseURL?: string } | undefined): string | undefined {
  if (!config) return undefined;
  for (const candidate of [config.url, config.baseURL]) {
    if (!candidate) continue;
    try {
      return new URL(candidate, config.baseURL || undefined).hostname;
    } catch {
      /* relative url without a base: try the next candidate */
    }
  }
  return undefined;
}
