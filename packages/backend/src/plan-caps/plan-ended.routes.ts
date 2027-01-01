/**
 * What the routes that handle connectors, tools and MCP servers do once a
 * Cloud workspace's trial or plan has ended
 * (LicenseGuardService.checkPlanNotEnded).
 *
 * - `blocked`: creates, changes or removes a connector, a tool, one of their
 *   settings or a stored credential, or changes an MCP server.
 *   PlanEndedInterceptor refuses it before the handler runs.
 * - `open`: works as before. It changes none of those, only stops something,
 *   or the handler checks the plan itself.
 *
 * Deleting the whole workspace stays possible and takes its connectors, tools
 * and credentials with it: OrganizationsService.deleteOrganization deletes in
 * the database, not through these routes.
 *
 * Every route that is not a GET in the controllers of connectors/, adapters/,
 * file-search/, usage-analytics/ and mcp-servers/ must be listed here:
 * plan-ended.routes.spec.ts fails on a missing one, so a new route cannot ship
 * without a decision. Routes elsewhere (licence, billing, workspace, account,
 * members, roles) are never blocked by this table.
 *
 * Keys are `<ControllerClass>.<handler>`, as in member-visibility.routes.ts.
 */
export type PlanEndedDecision = 'blocked' | 'open';

const BLOCKED: PlanEndedDecision = 'blocked';
const OPEN: PlanEndedDecision = 'open';

export const PLAN_ENDED_ROUTES: Readonly<Record<string, PlanEndedDecision>> = {
  // ── connectors ─────────────────────────────────────────────────────────
  'ConnectorsController.create': BLOCKED,
  'ConnectorsController.importAll': BLOCKED,
  'ConnectorsController.importFile': BLOCKED,
  'ConnectorsController.update': BLOCKED,
  'ConnectorsController.updateCredentialScope': BLOCKED,
  'ConnectorsController.updateOAuthConfig': BLOCKED,
  'ConnectorsController.updateOAuth1Config': BLOCKED,
  'ConnectorsController.updateLoginTokenConfig': BLOCKED,
  'ConnectorsController.updateEnvVars': BLOCKED,
  'ConnectorsController.setMyCredential': BLOCKED,
  'ConnectorsController.deleteMyCredential': BLOCKED,
  'ConnectorsController.initiateOAuth': BLOCKED,
  'ConnectorsController.discoverMcpTools': BLOCKED,
  'ConnectorsController.importSpec': BLOCKED,
  'ConnectorsController.importTools': BLOCKED,
  'ConnectorsController.resyncCatalog': BLOCKED,
  'ConnectorsController.remove': BLOCKED,
  // Tries the stored sign-in; changes nothing.
  'ConnectorsController.test': OPEN,

  // ── tools ──────────────────────────────────────────────────────────────
  'ToolsController.create': BLOCKED,
  'ToolsController.bulkCreate': BLOCKED,
  'ToolsController.update': BLOCKED,
  'ToolsController.setAnnotations': BLOCKED,
  'ToolsController.setResponseMapping': BLOCKED,
  'ToolsController.setProxy': BLOCKED,
  'ToolsController.remove': BLOCKED,
  // Runs the tool for real and stores its output schema. AI clients cannot
  // run tools once the plan has ended either.
  'ToolsController.testTool': BLOCKED,
  'ToolsController.previewMapping': OPEN,

  // ── sign-in at a provider ──────────────────────────────────────────────
  // Starting one is blocked. What finishes one (the provider's answer, and the
  // dashboard's half of it) needs the one-time state of a started sign-in, so
  // it only completes what began while the plan was running.
  'IopAuthController.authorize': BLOCKED,
  'IopAuthController.complete': OPEN,
  'MetaAuthController.authorize': BLOCKED,
  'MetaAuthController.chooseAccount': BLOCKED,
  'MetaAuthController.complete': OPEN,
  'SheinAuthController.authorize': BLOCKED,
  'SheinAuthController.complete': OPEN,
  'ShopeeAuthController.authorize': BLOCKED,
  'ShopeeAuthController.complete': OPEN,
  'TikTokShopAuthController.authorize': BLOCKED,
  'TikTokShopAuthController.complete': OPEN,
  'WooCommerceAuthController.authorize': BLOCKED,
  'WooCommerceAuthController.callback': OPEN,
  'McpOAuthCallbackController.acknowledgeNotification': OPEN,
  'McpOAuthCallbackController.complete': OPEN,
  // The connect page has its own session, unknown to the interceptor: the three
  // handlers that start a sign-in, store values or remove the stored credential
  // check the plan themselves.
  'McpOAuthCallbackController.connectPageConnect': OPEN,
  'McpOAuthCallbackController.connectPageVariables': OPEN,
  'McpOAuthCallbackController.connectPageRemove': OPEN,
  'McpOAuthCallbackController.connectPageSignIn': OPEN,
  'McpOAuthCallbackController.connectPageSwitch': OPEN,

  // ── catalog ────────────────────────────────────────────────────────────
  'AdaptersController.importAdapter': BLOCKED,
  'AdaptersController.installStarterPack': BLOCKED,
  'TikTokShopInstallController.install': BLOCKED,
  'AdaptersController.verify': OPEN,
  'SetupLinksController.resolve': OPEN,
  'SetupLinksController.open': OPEN,
  'TelegramManagedBotController.receive': OPEN,

  // ── File Search, File Share, Usage Analytics ───────────────────────────
  'FileSearchController.createDraft': BLOCKED,
  'FileSearchController.setPolicy': BLOCKED,
  'FileSearchController.updateSource': BLOCKED,
  'FileSearchController.startScan': BLOCKED,
  'FileSearchController.redescribe': BLOCKED,
  'FileSearchController.setSelection': BLOCKED,
  'FileSearchController.activate': BLOCKED,
  'FileSearchController.syncNow': BLOCKED,
  'FileSearchController.resume': BLOCKED,
  'FileSearchController.schedule': BLOCKED,
  'FileSearchController.description': BLOCKED,
  'FileSearchController.setRules': BLOCKED,
  'FileSearchController.test': OPEN,
  'FileSearchController.cancelScan': OPEN,
  'FileSearchController.pause': OPEN,
  'FileShareController.createConnector': BLOCKED,
  'FileShareController.revoke': OPEN,
  'FileShareController.download': OPEN,
  'FileShareController.downloadInternal': OPEN,
  'UsageAnalyticsController.ensure': BLOCKED,
  // Whether and how usage is reported, a privacy choice of the workspace.
  'UsageAnalyticsController.setSettings': OPEN,
  'UsageGroupsController.create': OPEN,
  'UsageGroupsController.rename': OPEN,
  'UsageGroupsController.remove': OPEN,
  'UsageGroupsController.assign': OPEN,
  'UsageGroupsController.import': OPEN,

  // ── webhooks, MCP servers, connections ─────────────────────────────────
  'WebhookIngestController.receive': OPEN,
  // Creating one is refused without a plan by checkCanCreateMcpServer.
  'McpServersController.create': OPEN,
  'McpServersController.update': BLOCKED,
  'McpServersController.assignConnectors': BLOCKED,
  'McpServersController.delete': OPEN,
  // Which servers an AI client may reach; the servers stay as they are.
  'McpConnectionsController.update': OPEN,
  'McpConnectionsController.revoke': OPEN,
};

/** Whether a route is refused once the plan has ended. Own keys only. */
export function blockedWhenPlanEnded(controller: string, handler: string): boolean {
  const key = `${controller}.${handler}`;
  return Object.prototype.hasOwnProperty.call(PLAN_ENDED_ROUTES, key) && PLAN_ENDED_ROUTES[key] === BLOCKED;
}
