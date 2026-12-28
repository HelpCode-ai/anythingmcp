/**
 * What eBay's error numbers mean, in our own words.
 *
 * A failed eBay call is stored without eBay's message, because the message can
 * quote the listing, the buyer or the request (call-content-policy.ts). A bare
 * number helps nobody who reads the log, so the numbers seen most often are
 * explained here. The texts are fixed and never contain anything of a call.
 *
 * Numbers are only unique within an API (the old Finding API also has an
 * 11002), so an entry applies only when the answer names the same `domain`.
 * Source: the `x-response-codes` of eBay's published OpenAPI files, and for
 * 1001 and 1002 the answer of eBay's gateway. Add a number only after checking
 * it there.
 */
const MEANINGS: Record<string, Record<string, string>> = {
  OAuth: {
    1001: 'the access token is not valid',
    1002: 'the access token is missing',
  },
  API_BROWSE: {
    11001: 'no item with this item id',
    11002: 'no item group with this id',
    11003: 'no item with this legacy item id',
    11005: 'this id is a single item, not an item group: read it as an item',
    11006: 'this id is an item group: read it as an item group',
    11010: 'variation SKU and variation id were both sent, only one is allowed',
    11501: 'a fieldgroups value this call does not accept',
    12001: 'the search needs a keyword, category, EPID or GTIN',
  },
  API_ACCOUNT: {
    20403: 'a field has an invalid value',
  },
  API_FINANCES: {
    135007: 'the transaction status filter has an invalid value',
    135011: 'the transaction status filter is required',
  },
  API_INVENTORY: {
    25001: 'a system error at eBay',
    25002: 'eBay refused the data of the offer or item',
    25006: 'a listing option is not valid',
    25709: 'a field has an invalid value',
    25710: 'the SKU, offer or other resource was not found',
    25713: 'the offer is not available',
  },
  API_MARKETING: {
    38201: 'an internal error at eBay',
    38240: 'the promotion status has an invalid value',
  },
};

/** Our explanation of an eBay error number, or undefined when we have none. */
export function ebayErrorMeaning(number: string, domains: readonly string[]): string | undefined {
  for (const domain of domains) {
    const meaning = MEANINGS[domain]?.[number];
    if (meaning) return meaning;
  }
  return undefined;
}
