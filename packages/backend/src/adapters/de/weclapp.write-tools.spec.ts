import * as adapter from './weclapp.json';
import axios, { AxiosError } from 'axios';
import { RestEngine } from '../../connectors/engines/rest.engine';

jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { __esModule: true, default: jest.fn(), AxiosError: actual.AxiosError };
});
const mockedAxios = axios as jest.MockedFunction<typeof axios>;
void AxiosError;

type Tool = {
  name: string;
  description: string;
  enabled?: boolean;
  parameters: { required?: string[]; properties: Record<string, any> };
  endpointMapping: Record<string, any>;
  annotations?: Record<string, unknown>;
};
const tools = (adapter as unknown as { tools: Tool[] }).tools;
const tool = (name: string) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};
const writes = tools.filter((t) => t.endpointMapping.method !== 'GET');

/**
 * weclapp's write tools. Request shapes follow weclapp's OpenAPI v2 file
 * (https://www.weclapp.com/api/openapi_v2.json) and its user guide, which
 * documents `PUT ...?ignoreMissingProperties=true` as the way to change single
 * fields: the responsible user on invoices, orders and parties is set with
 * that partial PUT, customers are created with POST /party and quotations
 * with their positions in one POST.
 */
describe('weclapp adapter: write tools', () => {
  const engine = new RestEngine(
    { getAccessToken: jest.fn(), refreshToken: jest.fn() } as any,
    { getToken: jest.fn(), forceRelogin: jest.fn() } as any,
  );
  const base = 'https://acme.weclapp.com/webapp/api/v2';
  const config = {
    baseUrl: base,
    authType: 'API_KEY' as const,
    authConfig: { headerName: 'AuthenticationToken', apiKey: 'token' },
  };
  const run = (name: string, params: Record<string, unknown>) =>
    engine.execute(config, tool(name).endpointMapping as any, params);
  const sent = () => mockedAxios.mock.calls[0][0] as any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.mockResolvedValue({ data: { id: '1' } });
  });

  it('sets one field of an invoice with a partial PUT', async () => {
    await run('weclapp_edit_sales_invoice', {
      salesInvoiceId: '4711',
      fields: { responsibleUserId: '3555' },
    });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe(`${base}/salesInvoice/id/4711`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
    expect(sent().data).toEqual({ responsibleUserId: '3555' });
    expect(sent().headers.AuthenticationToken).toBe('token');
  });

  it('passes the version for optimistic locking only when given', async () => {
    await run('weclapp_edit_party', {
      partyId: '7992',
      fields: { lastName: 'Mustermann-Neu' },
      version: '3',
      dryRun: true,
    });
    expect(sent().url).toBe(`${base}/party/id/7992`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true', dryRun: true });
    expect(sent().data).toEqual({ lastName: 'Mustermann-Neu', version: '3' });
  });

  it('never sends a PUT without ignoreMissingProperties, so fields left out are not wiped', () => {
    const puts = writes.filter((t) => t.endpointMapping.method === 'PUT');
    expect(puts.length).toBeGreaterThan(5);
    for (const t of puts) {
      expect({ tool: t.name, q: t.endpointMapping.queryParams?.ignoreMissingProperties }).toEqual({
        tool: t.name,
        q: 'true',
      });
    }
  });

  it('creates a customer with its address, letting weclapp assign the number', async () => {
    await run('weclapp_add_party', {
      partyType: 'ORGANIZATION',
      customer: true,
      company: 'Muster GmbH',
      responsibleUserId: '3555',
      addresses: [{ street1: 'Mustergasse 7', zipcode: '80331', city: 'München', countryCode: 'DE', primaryAddress: true }],
      fields: { customerPaymentMethodId: '3980', company: 'ignored, the explicit value wins' },
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/party`);
    expect(sent().data).toEqual({
      partyType: 'ORGANIZATION',
      customer: true,
      company: 'Muster GmbH',
      responsibleUserId: '3555',
      addresses: [{ street1: 'Mustergasse 7', zipcode: '80331', city: 'München', countryCode: 'DE', primaryAddress: true }],
      customerPaymentMethodId: '3980',
    });
  });

  it('creates a contact person as a PERSON party', async () => {
    await run('weclapp_add_contact_person', { firstName: 'Anna', lastName: 'Meier', email: 'anna@example.com' });
    expect(sent().data).toEqual({ partyType: 'PERSON', firstName: 'Anna', lastName: 'Meier', email: 'anna@example.com' });
  });

  it('creates a lead with its lead status', async () => {
    await run('weclapp_add_lead', { partyType: 'ORGANIZATION', company: 'Prospect AG', leadStatus: 'NEW' });
    expect(sent().url).toBe(`${base}/party`);
    expect(sent().data).toEqual({ partyType: 'ORGANIZATION', company: 'Prospect AG', leadStatus: 'NEW' });
  });

  it('creates a quotation with its positions in one call', async () => {
    const quotationItems = [
      { articleId: '5101', positionNumber: 1, quantity: '2', unitPrice: '119.00', manualUnitPrice: true },
      { articleId: '5102', positionNumber: 2, quantity: '1', invoicingType: 'FIXED_PRICE' },
    ];
    await run('weclapp_add_quotation', { customerId: '7992', quotationItems, validTo: 1767225600000 });
    expect(sent().url).toBe(`${base}/quotation`);
    expect(sent().data).toEqual({ customerId: '7992', quotationItems, validTo: 1767225600000 });
  });

  it('creates a sales order and a purchase order with positions', async () => {
    const orderItems = [{ articleId: '5101', quantity: '3' }];
    await run('weclapp_add_sales_order', { customerId: '7992', orderItems, orderNumberAtCustomer: 'PO-778' });
    expect(sent().url).toBe(`${base}/salesOrder`);
    expect(sent().data).toEqual({ customerId: '7992', orderItems, orderNumberAtCustomer: 'PO-778' });

    mockedAxios.mockClear();
    await run('weclapp_add_purchase_order', { supplierId: '812', purchaseOrderItems: orderItems, warehouseId: '20' });
    expect(sent().url).toBe(`${base}/purchaseOrder`);
    expect(sent().data).toEqual({ supplierId: '812', purchaseOrderItems: orderItems, warehouseId: '20' });
  });

  it('changes the status of a sales order with the status alone', async () => {
    await run('weclapp_set_sales_order_status', { salesOrderId: '4400', status: 'ORDER_ENTRY_IN_PROGRESS' });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe(`${base}/salesOrder/id/4400`);
    expect(sent().data).toEqual({ status: 'ORDER_ENTRY_IN_PROGRESS' });
  });

  it('sends a JSON body to actions that take none, which weclapp requires (415 otherwise)', async () => {
    await run('weclapp_cancel_sales_order', { salesOrderId: '4400' });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/salesOrder/id/4400/cancelOrManuallyClose`);
    expect(sent().data).toEqual({});

    mockedAxios.mockClear();
    await run('weclapp_invoice_sales_order', { salesOrderId: '4400' });
    expect(sent().url).toBe(`${base}/salesOrder/id/4400/createSalesInvoice`);
    expect(sent().data).toEqual({});
  });

  it('can invoice several orders of one customer together', async () => {
    await run('weclapp_invoice_sales_order', { salesOrderId: '4400', additionalSalesOrderIds: ['4401', '4402'] });
    expect(sent().data).toEqual({ additionalSalesOrderIds: ['4401', '4402'] });
  });

  it('uses the quotation status action', async () => {
    await run('weclapp_set_quotation_status', { quotationId: '300', status: 'ACCEPTED' });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/quotation/id/300/updateStatus`);
    expect(sent().data).toEqual({ status: 'ACCEPTED' });
  });

  it('books stock with the quantity as a decimal string', async () => {
    await run('weclapp_book_stock_in', { articleId: '5101', quantity: '80', targetStoragePlaceId: '9' });
    expect(sent().url).toBe(`${base}/warehouseStockMovement/bookIncomingMovement`);
    expect(sent().data).toEqual({ articleId: '5101', quantity: '80', targetStoragePlaceId: '9' });
    expect(tool('weclapp_book_stock_out').parameters.properties.quantity.type).toBe('string');
  });

  it('replaces the article price list with the list it is given', async () => {
    const articlePrices = [{ id: '61' }, { id: '62', price: '159.99' }];
    await run('weclapp_set_article_prices', { articleId: '5101', articlePrices, version: '7' });
    expect(sent().url).toBe(`${base}/article/id/5101`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
    expect(sent().data).toEqual({ articlePrices, version: '7' });
  });

  it('adds a comment, a task and a time record', async () => {
    await run('weclapp_add_comment', {
      entityName: 'salesOrder',
      entityId: '4400',
      comment: 'Customer called',
      privateComment: false,
      publicComment: false,
      solution: false,
    });
    expect(sent().url).toBe(`${base}/comment`);
    expect(sent().data).toEqual({
      entityName: 'salesOrder',
      entityId: '4400',
      comment: 'Customer called',
      privateComment: false,
      publicComment: false,
      solution: false,
    });

    mockedAxios.mockClear();
    await run('weclapp_add_task', { subject: 'Call back', assignees: [{ userId: '3555' }], taskPriority: 'HIGH' });
    expect(sent().url).toBe(`${base}/task`);
    expect(sent().data).toEqual({ subject: 'Call back', assignees: [{ userId: '3555' }], taskPriority: 'HIGH' });

    mockedAxios.mockClear();
    await run('weclapp_add_time_record', {
      userId: '3555',
      startDate: 1767258000000,
      durationSeconds: 5400,
      billableDurationSeconds: 5400,
      salesOrderId: '4400',
    });
    expect(sent().url).toBe(`${base}/timeRecord`);
    expect(sent().data).toEqual({
      userId: '3555',
      startDate: 1767258000000,
      durationSeconds: 5400,
      billableDurationSeconds: 5400,
      salesOrderId: '4400',
    });
  });

  it('reads reference lists by name, with weclapp filters as query parameters', async () => {
    await run('weclapp_list_reference_data', { resource: 'user', filter: 'lastName-ilike=%meier%', properties: 'id,lastName' });
    expect(sent().method).toBe('GET');
    expect(sent().url).toBe(`${base}/user`);
    expect(sent().params).toEqual({ properties: 'id,lastName', 'lastName-ilike': '%meier%' });
  });

  it('encodes ids into the path, so an id cannot reach another route', async () => {
    await run('weclapp_edit_task', { taskId: '1/../../salesOrder/id/2', fields: { taskStatus: 'COMPLETED' } });
    expect(sent().url).toBe(`${base}/task/id/1%2F..%2F..%2FsalesOrder%2Fid%2F2`);
  });

  it('sets the fixed-responsible flag of a party only when it is given', async () => {
    await run('weclapp_set_party_responsible', { partyId: '7992', responsibleUserId: '3555', fixedResponsibleUser: true });
    expect(sent().url).toBe(`${base}/party/id/7992`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
    expect(sent().data).toEqual({ responsibleUserId: '3555', fixedResponsibleUser: true });
    jest.clearAllMocks();
    await run('weclapp_set_party_responsible', { partyId: '7992', responsibleUserId: '3555' });
    expect(sent().data).toEqual({ responsibleUserId: '3555' });
  });

  it('adds a party e-mail entry, then assigns it to invoices, with partial PUTs', async () => {
    const partyEmailAddresses = [{ id: '901', toAddresses: 'info@example.com' }, { toAddresses: 'rechnung@example.com' }];
    await run('weclapp_set_party_emails', { partyId: '7992', partyEmailAddresses });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe(`${base}/party/id/7992`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
    expect(sent().data).toEqual({ partyEmailAddresses });
    jest.clearAllMocks();
    await run('weclapp_set_party_emails', { partyId: '7992', salesInvoiceEmailAddressesId: '902', salesOrderEmailAddressesId: '902', version: '4' });
    expect(sent().data).toEqual({ salesInvoiceEmailAddressesId: '902', salesOrderEmailAddressesId: '902', version: '4' });
  });

  it('sets the payment state of a sales open item, installed switched off', async () => {
    const t = tool('weclapp_set_sales_open_item_payment_state');
    expect(t.enabled).toBe(false);
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(t.parameters.required).toEqual(['salesOpenItemId', 'paymentState']);
    await run('weclapp_set_sales_open_item_payment_state', { salesOpenItemId: '612', paymentState: 'PAID', datePaid: 1767225600000 });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/salesOpenItem/id/612/updatePaymentState`);
    expect(sent().data).toEqual({ paymentState: 'PAID', datePaid: 1767225600000 });
  });

  it('reads open items, stock movements and production orders with weclapp filters', async () => {
    for (const [name, path] of [
      ['weclapp_list_sales_open_items', '/salesOpenItem'],
      ['weclapp_list_warehouse_stock_movements', '/warehouseStockMovement'],
      ['weclapp_list_production_orders', '/productionOrder'],
    ]) {
      jest.clearAllMocks();
      await run(name, { filter: 'salesInvoiceId-in=[4711,4712]', pageSize: 50 });
      expect(sent().method).toBe('GET');
      expect(sent().url).toBe(`${base}${path}`);
      expect(sent().params).toEqual({ pageSize: 50, 'salesInvoiceId-in': '[4711,4712]' });
    }
  });

  it('reads the current user and the translations of a record', async () => {
    await run('weclapp_get_current_user', {});
    expect(sent().url).toBe(`${base}/user/currentUser`);
    jest.clearAllMocks();
    await run('weclapp_get_property_translations', { entityName: 'article', entityId: '5101', locale: 'en', propertyNames: ['name', 'description'] });
    expect(sent().url).toBe(`${base}/propertyTranslation/readPropertyTranslations`);
    expect(sent().params).toEqual({ entityName: 'article', entityId: '5101', locale: 'en', propertyNames: ['name', 'description'] });
  });

  // weclapp API v2 (https://www.weclapp.com/api/openapi_v2.yaml): GET /{entity}/id/{id},
  // GET /notification, GET /externalConnection[/id/{id}], GET /salesChannel/activeSalesChannels.
  it('reads one reference record by id, with the same resources as the reference list', async () => {
    const t = tool('weclapp_get_reference_record');
    expect(t.parameters.required).toEqual(['resource', 'id']);
    expect(t.parameters.properties.resource.enum).toEqual(tool('weclapp_list_reference_data').parameters.properties.resource.enum);
    expect(t.parameters.properties.resource.enum).toEqual(expect.arrayContaining(['tax', 'articleCategory', 'user']));
    await run('weclapp_get_reference_record', { resource: 'tax', id: '3008' });
    expect(sent().method).toBe('GET');
    expect(sent().url).toBe(`${base}/tax/id/3008`);
    jest.clearAllMocks();
    await run('weclapp_get_reference_record', { resource: 'articleCategory', id: '1/../../party' });
    expect(sent().url).toBe(`${base}/articleCategory/id/1%2F..%2F..%2Fparty`);
  });

  it('reads notifications and external connections with weclapp filters', async () => {
    for (const [name, path, filter, key, value] of [
      ['weclapp_list_notifications', '/notification', 'read-eq=false', 'read-eq', 'false'],
      ['weclapp_list_external_connections', '/externalConnection', 'connectionType-eq=SHOPIFY', 'connectionType-eq', 'SHOPIFY'],
    ]) {
      jest.clearAllMocks();
      await run(name, { filter, sort: '-createdDate', page: 1, pageSize: 20 });
      expect(sent().method).toBe('GET');
      expect(sent().url).toBe(`${base}${path}`);
      expect(sent().params).toEqual({ page: 1, pageSize: 20, sort: '-createdDate', [key]: value });
    }
    jest.clearAllMocks();
    await run('weclapp_get_external_connection', { externalConnectionId: '4021' });
    expect(sent().url).toBe(`${base}/externalConnection/id/4021`);
    expect(tool('weclapp_get_external_connection').parameters.required).toEqual(['externalConnectionId']);
  });

  it('lists the active sales channels without parameters', async () => {
    await run('weclapp_list_active_sales_channels', {});
    expect(sent().method).toBe('GET');
    expect(sent().url).toBe(`${base}/salesChannel/activeSalesChannels`);
  });

  it('names the notification, connection, channel and reference-record reads in the instructions', () => {
    const ins = (adapter as unknown as { instructions: string }).instructions;
    for (const name of [
      'weclapp_get_reference_record',
      'weclapp_list_notifications',
      'weclapp_list_external_connections',
      'weclapp_get_external_connection',
      'weclapp_list_active_sales_channels',
    ]) {
      expect(`${name}:${ins.includes(`\`${name}\``)}`).toBe(`${name}:true`);
    }
  });

  it('installs every delete switched off', () => {
    const deletes = writes.filter((t) => t.endpointMapping.method === 'DELETE');
    expect(deletes.map((t) => t.name).sort()).toEqual([
      'weclapp_delete_comment',
      'weclapp_delete_party',
      'weclapp_delete_quotation',
      'weclapp_delete_sales_order',
      'weclapp_delete_task',
      'weclapp_delete_time_record',
    ]);
    for (const t of deletes) expect({ tool: t.name, enabled: t.enabled }).toEqual({ tool: t.name, enabled: false });
  });

  it('asks the model to confirm every write with the user', () => {
    for (const t of writes) {
      expect({ tool: t.name, confirms: /confirm/i.test(t.description) }).toEqual({ tool: t.name, confirms: true });
    }
  });

  it('marks the status changes and the cancellation as destructive', () => {
    expect(tool('weclapp_cancel_sales_order').annotations).toMatchObject({ destructiveHint: true });
    expect(tool('weclapp_set_quotation_status').annotations).toMatchObject({ destructiveHint: true });
  });

  /**
   * Catalog re-sync matches tools by name. A catalog tool named like one a
   * workspace built itself on an installed weclapp connector would overwrite
   * that tool on the next update. These are the weclapp_* names in use on
   * installed weclapp connectors on the cloud (13 Oct 2026).
   */
  it('reuses no tool name customers already gave their own weclapp tools', () => {
    const customerNames = [
      'weclapp_angebot_erstellen_v2', 'weclapp_book_productionorder', 'weclapp_count_articles',
      'weclapp_create_article', 'weclapp_create_contact', 'weclapp_create_delivery_note',
      'weclapp_create_manufacturer', 'weclapp_create_opportunity', 'weclapp_create_party',
      'weclapp_create_purchase_order', 'weclapp_create_quotation', 'weclapp_create_sales_invoice',
      'weclapp_create_sales_order', 'weclapp_create_salesorder', 'weclapp_create_shipment',
      'weclapp_create_stockmovement', 'weclapp_create_supply_source', 'weclapp_create_unit',
      'weclapp_create_variant_article', 'weclapp_find_purchase_invoices', 'weclapp_find_quotation',
      'weclapp_get_article_supply_source', 'weclapp_get_batch_number', 'weclapp_get_contact',
      'weclapp_get_delivery_note', 'weclapp_get_invoice', 'weclapp_get_open_item', 'weclapp_get_opportunity',
      'weclapp_get_party', 'weclapp_get_productionorder', 'weclapp_get_purchase_order',
      'weclapp_get_sales_invoice', 'weclapp_get_sales_order', 'weclapp_get_salesorder',
      'weclapp_get_warehousestock', 'weclapp_list_article_categories', 'weclapp_list_article_prices',
      'weclapp_list_bank_transactions', 'weclapp_list_batch_numbers', 'weclapp_list_contacts',
      'weclapp_list_customs_tariff_numbers', 'weclapp_list_delivery_notes', 'weclapp_list_incoming_goods',
      'weclapp_list_manufacturers', 'weclapp_list_open_items', 'weclapp_list_parties',
      'weclapp_list_purchase_open_items', 'weclapp_list_purchase_orders', 'weclapp_list_shipments',
      'weclapp_list_stock_movements', 'weclapp_list_storage_places', 'weclapp_list_supply_sources',
      'weclapp_list_units', 'weclapp_list_users', 'weclapp_list_warehouse_stock', 'weclapp_list_warehouses',
      'weclapp_match_bank_to_purchase_open_item', 'weclapp_set_purchase_payment_state',
      'weclapp_update_article', 'weclapp_update_contact', 'weclapp_update_delivery_note',
      'weclapp_update_invoice', 'weclapp_update_open_item', 'weclapp_update_opportunity',
      'weclapp_update_party', 'weclapp_update_purchase_order', 'weclapp_update_quotation',
      'weclapp_update_recurring_invoice', 'weclapp_update_sales_invoice', 'weclapp_update_sales_order',
      'weclapp_update_salesorder',
      // Seen on Cloud weclapp connectors on 27 Nov 2026.
      'weclapp_add_purchase_invoice', 'weclapp_edit_purchase_order', 'weclapp_edit_supply_source',
      'weclapp_edit_article_supply_source', 'weclapp_list_incoming_bookings', 'weclapp_update_incoming_bookings',
      'weclapp_get_incoming_goods', 'weclapp_update_incoming_goods', 'weclapp_list_shipment_documents',
      'weclapp_create_production_order', 'weclapp_update_production_order', 'weclapp_add_purchase_order_status',
    ];
    const ours = new Set(tools.map((t) => t.name));
    expect(customerNames.filter((n) => ours.has(n))).toEqual([]);
  });
});

/**
 * Purchasing, incoming goods and purchase invoices. Bodies follow weclapp's
 * OpenAPI v2 file; the rules in the descriptions come from refusals weclapp
 * gave on Cloud: a production order is created only in ENTRY_IN_PROGRESS
 * (null and NEW answer 400), `targetQuantity` of a position is read-only,
 * a purchase invoice position with its own price needs manualUnitPrice.
 */
describe('weclapp adapter: purchasing, incoming goods and purchase invoices', () => {
  const engine = new RestEngine(
    { getAccessToken: jest.fn(), refreshToken: jest.fn() } as any,
    { getToken: jest.fn(), forceRelogin: jest.fn() } as any,
  );
  const base = 'https://acme.weclapp.com/webapp/api/v2';
  const config = {
    baseUrl: base,
    authType: 'API_KEY' as const,
    authConfig: { headerName: 'AuthenticationToken', apiKey: 'token' },
  };
  const run = (name: string, params: Record<string, unknown>) =>
    engine.execute(config, tool(name).endpointMapping as any, params);
  const sent = () => mockedAxios.mock.calls[0][0] as any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.mockResolvedValue({ data: { id: '1' } });
  });

  it('creates production orders in ENTRY_IN_PROGRESS with components by quantity', async () => {
    const t = tool('weclapp_add_production_order');
    expect(t.parameters.properties.status).toBeUndefined();
    expect(t.description).not.toMatch(/fills the components/);
    await run('weclapp_add_production_order', {
      articleId: '21943439',
      targetQuantity: '123',
      warehouseId: '6603425',
      targetStartDate: 1794956400000,
      targetEndDate: 1795042800000,
      productionOrderItems: [{ articleId: '11830049', quantity: '123' }],
      dryRun: true,
    });
    expect(sent().url).toBe(`${base}/productionOrder`);
    expect(sent().params).toEqual({ dryRun: true });
    expect(sent().data).toEqual({
      articleId: '21943439',
      targetQuantity: '123',
      warehouseId: '6603425',
      targetStartDate: 1794956400000,
      targetEndDate: 1795042800000,
      status: 'ENTRY_IN_PROGRESS',
      productionOrderItems: [{ articleId: '11830049', quantity: '123' }],
    });
    expect(tool('weclapp_edit_production_order').parameters.properties.fields.description).not.toMatch(/"status"/);
  });

  it('records a purchase invoice with its positions and order links, dry run first', async () => {
    const purchaseInvoiceItems = [
      {
        title: 'Freight 18.11.2026',
        quantity: '1',
        unitPrice: '245.71',
        manualUnitPrice: true,
        taxId: '3691',
        accountId: '5925',
        purchaseInvoiceItemRelationships: [{ purchaseOrderItemId: '98266', quantity: '1' }],
      },
    ];
    await run('weclapp_record_purchase_invoice', {
      supplierId: '12301',
      invoiceNumber: '0242145804',
      invoiceDate: 1795388400000,
      purchaseInvoiceType: 'STANDARD_INVOICE',
      purchaseInvoiceItems,
      purchaseOrders: [{ id: '98264' }],
      dryRun: true,
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/purchaseInvoice`);
    expect(sent().params).toEqual({ dryRun: true });
    expect(sent().data).toEqual({
      supplierId: '12301',
      invoiceNumber: '0242145804',
      invoiceDate: 1795388400000,
      purchaseInvoiceType: 'STANDARD_INVOICE',
      purchaseInvoiceItems,
      purchaseOrders: [{ id: '98264' }],
    });
  });

  it('creates purchase invoices and incoming goods from an order with the documented actions', async () => {
    await run('weclapp_create_purchase_invoice_from_purchase_order', {
      purchaseOrderId: '98264',
      invoiceNumber: 'RE-1',
      invoiceDate: 1795388400000,
      invoiceType: 'PREPAYMENT_INVOICE',
    });
    expect(sent().url).toBe(`${base}/purchaseOrder/id/98264/createPurchaseInvoice`);
    expect(sent().data).toEqual({ invoiceNumber: 'RE-1', invoiceDate: 1795388400000, invoiceType: 'PREPAYMENT_INVOICE' });

    mockedAxios.mockClear();
    const customAttributes = [{ attributeDefinitionId: '4711', dateValue: 1795388400000 }];
    await run('weclapp_create_incoming_goods_from_purchase_order', { purchaseOrderId: '98264', customAttributes });
    expect(sent().url).toBe(`${base}/purchaseOrder/id/98264/createIncomingGoods`);
    expect(sent().data).toEqual({ customAttributes });

    mockedAxios.mockClear();
    await run('weclapp_create_purchase_invoice_from_incoming_goods', { incomingGoodsId: '9000' });
    expect(sent().url).toBe(`${base}/incomingGoods/id/9000/createPurchaseInvoice`);
    expect(sent().data).toEqual({});
  });

  it('sends purchase order status and close actions with a JSON body', async () => {
    await run('weclapp_set_purchase_order_status', { purchaseOrderId: '98264', status: 'CONFIRMED' });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/purchaseOrder/id/98264/updateStatus`);
    expect(sent().params).toBeUndefined();
    expect(sent().data).toEqual({ status: 'CONFIRMED' });

    mockedAxios.mockClear();
    await run('weclapp_close_purchase_order', { purchaseOrderId: '98264' });
    expect(sent().url).toBe(`${base}/purchaseOrder/id/98264/manuallyClose`);
    expect(sent().data).toEqual({});
  });

  it('reads and enters the bookings of incoming goods', async () => {
    await run('weclapp_read_incoming_bookings', { incomingGoodsId: '9000' });
    expect(sent().method).toBe('GET');
    expect(sent().url).toBe(`${base}/incomingGoods/id/9000/incomingBookings`);

    mockedAxios.mockClear();
    const incomingBookings = [
      { incomingGoodsItemId: '9001', quantity: '20', batchNumber: 'CH-1', expirationDate: 1798758000000, storagePlaceId: '812', bookIntoWarehouse: false },
    ];
    await run('weclapp_enter_incoming_bookings', { incomingGoodsId: '9000', incomingBookings });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/incomingGoods/id/9000/updateIncomingBookings`);
    expect(sent().data).toEqual({ incomingBookings });
  });

  it('offers no dryRun on actions weclapp carries out regardless, and says so', () => {
    const noDryRun = [
      'weclapp_set_purchase_order_status',
      'weclapp_close_purchase_order',
      'weclapp_create_incoming_goods_from_purchase_order',
      'weclapp_enter_incoming_bookings',
      'weclapp_create_purchase_invoice_from_purchase_order',
      'weclapp_create_purchase_invoice_from_incoming_goods',
      'weclapp_fast_production_booking',
    ];
    for (const name of noDryRun) {
      const t = tool(name);
      expect({ name, dryRun: t.parameters.properties.dryRun }).toEqual({ name, dryRun: undefined });
      expect({ name, says: /No dry run/.test(t.description) }).toEqual({ name, says: true });
      expect(adapter.instructions).toContain(`\`${name}\``);
    }
  });

  it('books stock with a custom attribute such as a reason', async () => {
    const customAttributes = [{ attributeDefinitionId: '4711', selectedValueId: '4720' }];
    await run('weclapp_book_stock_out', { articleId: '5101', quantity: '3', customAttributes });
    expect(sent().url).toBe(`${base}/warehouseStockMovement/bookOutgoingMovement`);
    expect(sent().data).toEqual({ articleId: '5101', quantity: '3', customAttributes });
  });

  it('lists and downloads the documents of a record', async () => {
    await run('weclapp_list_documents', { entityName: 'purchaseOrder', entityId: '98264' });
    expect(sent().url).toBe(`${base}/document`);
    expect(sent().params).toEqual({ entityName: 'purchaseOrder', entityId: '98264' });
    const dl = tool('weclapp_download_document') as Tool & { responseMapping?: { binary?: unknown } };
    expect(dl.endpointMapping.path).toBe('/document/id/{documentId}/download');
    expect(dl.responseMapping?.binary).toBeDefined();
  });

  it('changes purchase orders, incoming goods, invoices and supply sources with partial PUTs', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['weclapp_change_purchase_order', { purchaseOrderId: '98264', fields: { confirmationNumber: 'AB-1' } }, '/purchaseOrder/id/98264'],
      ['weclapp_edit_incoming_goods', { incomingGoodsId: '9000', fields: { deliveryNoteNumber: 'LS-1' } }, '/incomingGoods/id/9000'],
      ['weclapp_edit_purchase_invoice', { purchaseInvoiceId: '5500', fields: { dueDate: 1795388400000 } }, '/purchaseInvoice/id/5500'],
      ['weclapp_change_supply_source', { articleSupplySourceId: '301', fields: { articleNumber: 'SUP-1' } }, '/articleSupplySource/id/301'],
    ];
    for (const [name, params, path] of cases) {
      mockedAxios.mockClear();
      await run(name, params);
      expect(sent().method).toBe('PUT');
      expect(sent().url).toBe(`${base}${path}`);
      expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
      expect(sent().data).toEqual(params.fields);
    }
  });

  it('creates an internal shipment and installs the custom attribute editor switched off', async () => {
    await run('weclapp_add_shipment', {
      shipmentType: 'INTERNAL',
      warehouseId: '20',
      destinationWarehouseId: '21',
      shipmentItems: [{ articleId: '5101', quantity: '300' }],
      dryRun: true,
    });
    expect(sent().url).toBe(`${base}/shipment`);
    expect(sent().data).toEqual({
      shipmentType: 'INTERNAL',
      warehouseId: '20',
      destinationWarehouseId: '21',
      shipmentItems: [{ articleId: '5101', quantity: '300' }],
    });
    expect(tool('weclapp_edit_custom_attribute_definition').enabled).toBe(false);
  });
});

/**
 * Document upload and API v3 production orders. weclapp's `POST
 * /document/upload` takes the file's bytes as the body (OpenAPI v2 and v3:
 * no multipart or base64 alternative), so the tool uses bodyEncoding
 * "binary". Production orders with component quantities go through API v3
 * (`componentQuantity` is writable there, not in v2), on the same host.
 */
describe('weclapp adapter: document upload and API v3 production orders', () => {
  const PDF = Buffer.from('%PDF-1.7');
  const fileUploads = {
    resolveForEngine: jest.fn().mockResolvedValue({ buffer: PDF, filename: 'AB.pdf', contentType: 'application/pdf' }),
  };
  const engine = new RestEngine(
    { getAccessToken: jest.fn(), refreshToken: jest.fn() } as any,
    { getToken: jest.fn(), forceRelogin: jest.fn() } as any,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fileUploads as any,
  );
  const base = 'https://acme.weclapp.com/webapp/api/v2';
  const v3 = 'https://acme.weclapp.com/webapp/api/v3';
  const config = {
    baseUrl: base,
    authType: 'API_KEY' as const,
    authConfig: { headerName: 'AuthenticationToken', apiKey: 'token' },
    organizationId: 'org-1',
  };
  // The engine gets the mapping after {{VAR}} interpolation; do the same here.
  const mapping = (name: string) =>
    JSON.parse(JSON.stringify(tool(name).endpointMapping).split('{{WECLAPP_TENANT}}').join('acme'));
  const run = (name: string, params: Record<string, unknown>) => engine.execute(config, mapping(name), params);
  const sent = () => mockedAxios.mock.calls[0][0] as any;
  const ref = 'amcp-file:0123456789abcdef01234567';

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.mockResolvedValue({ data: { id: '1' } });
  });

  it('attaches a file to a record with the PDF as the raw body', async () => {
    await run('weclapp_upload_document', {
      entityName: 'purchaseOrder',
      entityId: '98264',
      name: 'AB-4711.pdf',
      file: ref,
    });
    expect(fileUploads.resolveForEngine).toHaveBeenCalledWith(ref, 'org-1');
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${base}/document/upload`);
    expect(sent().params).toEqual({ entityName: 'purchaseOrder', entityId: '98264', name: 'AB-4711.pdf' });
    expect(Buffer.isBuffer(sent().data) && sent().data.equals(PDF)).toBe(true);
    expect(sent().headers['Content-Type']).toBe('application/pdf');
    const t = tool('weclapp_upload_document');
    expect(t.parameters.required).toEqual(['entityName', 'entityId', 'name', 'file']);
    expect(t.parameters.properties.dryRun).toBeUndefined();
    expect(adapter.instructions).toContain('`weclapp_upload_document`, `weclapp_process_purchase_invoice_document`');
  });

  it('hands an invoice file to weclapp recognition as multipart, installed switched off', async () => {
    await run('weclapp_process_purchase_invoice_document', { file: ref });
    expect(sent().url).toBe(`${base}/purchaseInvoice/startInvoiceDocumentProcessing/multipartUpload`);
    expect(sent().headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    expect(sent().data.getBuffer().toString()).toContain('name="filename"; filename="AB.pdf"');
    expect(tool('weclapp_process_purchase_invoice_document').enabled).toBe(false);
  });

  it('creates a production order with component quantities through API v3', async () => {
    const items = [
      { articleId: '4489', positionNumber: 0, componentQuantity: '12' },
      { articleId: '4494', positionNumber: 1, componentQuantity: '1' },
    ];
    await run('weclapp_create_production_order_v3', {
      articleId: '13233',
      targetQuantity: '2',
      warehouseId: '20',
      targetStartDate: 1792101600000,
      targetEndDate: 1792101600000,
      productionOrderItems: items,
      dryRun: true,
    });
    expect(sent().method).toBe('POST');
    expect(sent().url).toBe(`${v3}/productionOrder`);
    expect(sent().params).toEqual({ dryRun: true });
    expect(sent().data).toEqual({
      articleId: '13233',
      targetQuantity: '2',
      warehouseId: '20',
      targetStartDate: 1792101600000,
      targetEndDate: 1792101600000,
      status: 'ENTRY_IN_PROGRESS',
      productionOrderItems: items,
    });
  });

  it('reads and changes a production order through API v3 with a partial PUT', async () => {
    await run('weclapp_get_production_order_v3', { productionOrderId: '777' });
    expect(sent().url).toBe(`${v3}/productionOrder/id/777`);
    mockedAxios.mockClear();
    const fields = { productionOrderItems: [{ id: '901', componentQuantity: '14' }, { id: '902' }], status: 'STARTED' };
    await run('weclapp_update_production_order_v3', { productionOrderId: '777', fields, version: '3' });
    expect(sent().method).toBe('PUT');
    expect(sent().url).toBe(`${v3}/productionOrder/id/777`);
    expect(sent().params).toEqual({ ignoreMissingProperties: 'true' });
    expect(sent().data).toEqual({ ...fields, version: '3' });
  });

  it('keeps every v3 call on the tenant host', () => {
    for (const name of ['weclapp_create_production_order_v3', 'weclapp_get_production_order_v3', 'weclapp_update_production_order_v3']) {
      expect(tool(name).endpointMapping.path.startsWith('https://{{WECLAPP_TENANT}}.weclapp.com/webapp/api/v3/')).toBe(true);
    }
  });
});
