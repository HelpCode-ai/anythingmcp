import * as adapter from './ecwid.json';
const a = adapter as unknown as {
  instructions: string;
  connector: { baseUrl: string; authType: string };
  tools: Array<{
    name: string;
    description: string;
    parameters: { properties: Record<string, { pattern?: string }>; required?: string[] };
    endpointMapping: { method: string; path: string; queryParams?: Record<string, string>; bodyMapping?: Record<string, string> };
    annotations?: Record<string, boolean>;
    enabled?: boolean;
  }>;
};
const tool = (name: string) => a.tools.find((t) => t.name === name)!;

describe('ecwid adapter — static spec conformance', () => {
  it('store-templated base URL', () => {
    expect(a.connector.baseUrl).toBe('https://app.ecwid.com/api/v3/{{ECWID_STORE_ID}}');
  });
  it('Bearer auth', () => expect(a.connector.authType).toBe('BEARER_TOKEN'));

  // docs.ecwid.com → Products → Product images and videos
  describe('product images', () => {
    it('uploads by externalUrl to the documented endpoints', () => {
      expect(tool('ecwid_set_main_product_image').endpointMapping).toMatchObject({
        method: 'POST',
        path: '/products/{productId}/image',
        queryParams: { externalUrl: '$imageUrl' },
      });
      expect(tool('ecwid_add_product_gallery_image').endpointMapping).toMatchObject({
        method: 'POST',
        path: '/products/{productId}/gallery',
        queryParams: { externalUrl: '$imageUrl', fileName: '$fileName' },
      });
    });

    it.each(['ecwid_set_main_product_image', 'ecwid_add_product_gallery_image'])('%s takes HTTPS image URLs only', (name) => {
      const { properties, required } = tool(name).parameters;
      expect(required).toEqual(['productId', 'imageUrl']);
      const pattern = new RegExp(properties.imageUrl.pattern!);
      expect(pattern.test('https://cdn.example.com/a.jpg')).toBe(true);
      expect(pattern.test('http://cdn.example.com/a.jpg')).toBe(false);
    });

    it('says what happens to existing images, and marks only the replacing tool destructive', () => {
      expect(tool('ecwid_set_main_product_image').description).toContain('REPLACES');
      expect(tool('ecwid_set_main_product_image').annotations?.destructiveHint).toBe(true);
      expect(tool('ecwid_add_product_gallery_image').description).toContain('nothing is replaced');
      expect(tool('ecwid_add_product_gallery_image').annotations?.destructiveHint).toBe(false);
    });

    it('names the scope the uploads need', () => expect(a.instructions).toContain('update_catalog'));

    // Ecwid documents no `media` field for the create call.
    it('does not offer images on create', () => {
      expect(tool('ecwid_create_product').parameters.properties).not.toHaveProperty('media');
      expect(tool('ecwid_create_product').endpointMapping.bodyMapping).not.toHaveProperty('media');
    });
  });

  // docs.ecwid.com → Products, Discounts → Promotions
  it.each(['ecwid_delete_product_gallery_image', 'ecwid_delete_main_product_image', 'ecwid_delete_promotion', 'ecwid_delete_category'])(
    '%s says it deletes and is marked destructive',
    (name) => {
      expect(tool(name).endpointMapping.method).toBe('DELETE');
      expect(tool(name).description).toMatch(/^DELETE .*cannot be restored/s);
      expect(tool(name).annotations?.destructiveHint).toBe(true);
    },
  );

  it('installs exactly the delete tools switched off, and says how to switch them on', () => {
    const deletes = a.tools.filter((t) => t.endpointMapping.method === 'DELETE').map((t) => t.name);
    expect(deletes).toHaveLength(4);
    expect(a.tools.filter((t) => t.enabled === false).map((t) => t.name)).toEqual(deletes);
    const section = a.instructions.split('\n\n').find((p) => p.startsWith('**Delete tools**'))!;
    for (const name of deletes) {
      expect(section).toContain(name);
      expect(tool(name).description).toContain('Installed switched off');
    }
    expect(section).toContain('**Enable**');
  });

  it('says what to do with the gallery copy while the delete tool is off', () => {
    const steps = a.instructions.split('\n\n').find((p) => p.startsWith('**Make a gallery image the main image**'))!;
    expect(steps).toContain('While that tool is switched off, stop after step 4');
  });

  it('says that a list passed to the product update replaces the old one', () => {
    const update = tool('ecwid_update_product');
    expect(update.description).toContain('REPLACES');
    expect(update.annotations?.destructiveHint).toBe(true);
    const { wholesalePrices } = update.parameters.properties as Record<string, { description?: string }>;
    expect(wholesalePrices.description).toContain('COMPLETE list');
  });

  it('points to the units of the store for weight and package size', () => {
    const { weight } = tool('ecwid_update_product').parameters.properties as Record<string, { description?: string }>;
    expect(weight.description).toContain('formatsAndUnits.weightUnit');
    expect(tool('ecwid_set_product_dimensions').description).toContain('formatsAndUnits.dimensionsUnit');
    expect(tool('ecwid_set_product_dimensions').parameters.required).toEqual(['productId', 'length', 'width', 'height']);
  });

  it('names the promotion scopes', () => {
    for (const scope of ['read_promotion', 'create_promotion', 'update_promotion', 'delete_promotion']) {
      expect(a.instructions).toContain(scope);
    }
  });

  // Ecwid's product has no such field: a sale price sent under it was lost.
  it('does not offer originalPrice', () => {
    expect(JSON.stringify(a.tools)).not.toContain('originalPrice');
  });

  // docs.ecwid.com → Products → Update product → options
  describe('product options', () => {
    const write = tool('ecwid_set_product_options');

    it('says that the whole list is replaced and has to be read first', () => {
      expect(write.description).toContain("REPLACES the product's whole list");
      expect(write.description).toContain('ecwid_get_product_options');
      expect(write.annotations?.destructiveHint).toBe(true);
      expect(write.parameters.required).toEqual(['productId', 'options']);
    });

    // Nested fields reach the model only through the description of the list.
    it('explains every documented field and type in the description of the list', () => {
      const { options } = write.parameters.properties as Record<string, { description?: string }>;
      for (const word of [
        'SELECT', 'RADIO', 'CHECKBOX', 'SIZE', 'SWATCHES', 'TEXTFIELD', 'TEXTAREA', 'DATE', 'FILES', 'required', 'defaultChoice',
        'priceModifierType', 'priceModifier', 'PERCENT', 'ABSOLUTE', 'hexCodes', 'imageId', 'useImageAsSwatchSelector', 'nameTranslated', 'textTranslated',
      ]) {
        expect(options.description).toContain(word);
      }
    });

    it('warns about the variations and never sends them', () => {
      expect(write.description).toContain('COMBINATION_CONTAINS_REMOVED_OPTION');
      expect(write.endpointMapping.bodyMapping).toEqual({ options: '$options' });
      expect(write.endpointMapping.queryParams).not.toHaveProperty('saveCombinations');
    });
  });

  it('tells the model to read the lowest price back', () => {
    const { lowestPriceSettings } = tool('ecwid_update_product').parameters.properties as Record<string, { description?: string }>;
    expect(lowestPriceSettings.description).toContain('updateCount 1');
    expect(lowestPriceSettings.description).toContain('read lowestPriceSettings.manualLowestPrice');
  });

  it('says what the API cannot do', () => {
    const section = a.instructions.split('\n\n').find((p) => p.startsWith("**Not possible through Ecwid's API**"))!;
    expect(section).toContain('withdrawal period');
    expect(section).toContain('"Buy Now"');
  });
});
