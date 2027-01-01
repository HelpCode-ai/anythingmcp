/**
 * The tools of the built-in Usage Analytics connector (#2249): the workspace's
 * own usage, for an AI client that writes a usage report. Read-only, no
 * credentials, no request leaves the server. Executed by UsageAnalyticsEngine
 * through the `usage_*` endpoint methods.
 *
 * Every tool is named exactly like its method, and the engine refuses any
 * other pairing: a role that allows a tool called `usage_overview` can never
 * be made to run `usage_by_person` by editing the tool behind the name.
 */

export const USAGE_ANALYTICS_METHODS = [
  'usage_overview',
  'usage_by_connector',
  'usage_by_role',
  'usage_by_group',
  'usage_trend',
  'usage_by_person',
] as const;
export type UsageAnalyticsMethod = (typeof USAGE_ANALYTICS_METHODS)[number];

/** The tool that lists people. Who may not use it cannot ask the other tools about one person either. */
export const USAGE_PERSON_METHOD: UsageAnalyticsMethod = 'usage_by_person';

/**
 * How the connector is stored: an existing connector type (no engine runs for
 * it) and a base URL nothing can be sent to. Both together identify it.
 */
export const USAGE_ANALYTICS_CONNECTOR_TYPE = 'WEBHOOK';
export const USAGE_ANALYTICS_BASE_URL = 'usage-analytics:';

/** The same as a Prisma filter. */
export const USAGE_ANALYTICS_CONNECTOR = { type: USAGE_ANALYTICS_CONNECTOR_TYPE, baseUrl: USAGE_ANALYTICS_BASE_URL } as const;

export function isUsageAnalyticsMethod(method: unknown): method is UsageAnalyticsMethod {
  return typeof method === 'string' && (USAGE_ANALYTICS_METHODS as readonly string[]).includes(method);
}

export function isUsageAnalyticsConnector(connector: { type?: unknown; baseUrl?: unknown } | null | undefined): boolean {
  return (
    !!connector &&
    String(connector.type) === USAGE_ANALYTICS_CONNECTOR_TYPE &&
    connector.baseUrl === USAGE_ANALYTICS_BASE_URL
  );
}

/** A tool of the built-in connector. Never decided by the method alone: a bridged MCP server can have a tool of the same name. */
export function isUsageAnalyticsTool(tool: { connectorType?: unknown; connectorConfig?: { baseUrl?: unknown } | null }): boolean {
  return isUsageAnalyticsConnector({ type: tool.connectorType, baseUrl: tool.connectorConfig?.baseUrl });
}

/** Longest period one call may cover. */
export const USAGE_MAX_DAYS = 366;
export const USAGE_DEFAULT_DAYS = 30;
/** Roles with fewer active people are shown together to a caller who may not see figures per person. */
export const USAGE_MIN_GROUP = 5;
/** More calls by one person on one day are bulk use: usually an automated job, not work by hand. */
export const USAGE_BULK_CALLS = 300;

export interface UsageAnalyticsBuiltinTool {
  name: UsageAnalyticsMethod;
  description: string;
  parameters: Record<string, unknown>;
  endpointMapping: { method: UsageAnalyticsMethod; path: string };
}

const PERIOD = {
  from: {
    type: 'string',
    description: `First day, YYYY-MM-DD (UTC). Default: ${USAGE_DEFAULT_DAYS} days ending on "to".`,
  },
  to: { type: 'string', description: 'Last day, included, YYYY-MM-DD (UTC). Default: today.' },
};
const CONNECTOR = {
  type: 'string',
  description: 'Only this connector: its id, or its exact name as usage_by_connector returns it.',
};
const COUNTS =
  'A call is one tool call made through AnythingMCP, not a chat or a message. Days are UTC. ' +
  'To compare groups of different size use calls_per_active_user, not the total.';

export function buildUsageAnalyticsTools(): UsageAnalyticsBuiltinTool[] {
  const tool = (
    name: UsageAnalyticsMethod,
    description: string,
    properties: Record<string, unknown>,
  ): UsageAnalyticsBuiltinTool => ({
    name,
    description,
    parameters: { type: 'object', properties },
    endpointMapping: { method: name, path: '' },
  });
  return [
    tool(
      'usage_overview',
      'Usage of this AnythingMCP workspace in a period, compared with a second one: calls, errors, set-up and active ' +
        'users, calls per active user, people active on 15 or more days, and how many calls come from bulk days (more than ' +
        `${USAGE_BULK_CALLS} calls by one person on one day). Start here for a usage report. ${COUNTS}`,
      {
        ...PERIOD,
        compare_from: {
          type: 'string',
          description: 'First day of the period to compare with. Default: the period of the same length just before "from".',
        },
        compare_to: { type: 'string', description: 'Last day of the period to compare with, included.' },
      },
    ),
    tool(
      'usage_by_connector',
      `Calls, errors and active users per connector, or per tool, most used first. ${COUNTS}`,
      {
        ...PERIOD,
        group_by: { type: 'string', enum: ['connector', 'tool'], description: 'Default connector.' },
        connector: CONNECTOR,
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Rows to return (default 50).' },
      },
    ),
    tool(
      'usage_by_role',
      'Calls, errors, people and active users per MCP role, optionally split by connector: which group uses what, and ' +
        `how much. A person with several roles counts in each of them, so the rows can add up to more than the total. ` +
        'For a caller who gets no figures per person (always while user names are switched off) it covers complete calendar ' +
        'months only (default: the last one), counts each person once, in the smallest of their roles, and shows roles with ' +
        `few active people together. ${COUNTS}`,
      {
        ...PERIOD,
        by_connector: { type: 'boolean', description: 'Also list the connectors each role used (default false).' },
      },
    ),
    tool(
      'usage_by_group',
      'Calls, errors, people, active users and average active days per group of people, usually departments, optionally ' +
        'split by connector. An administrator sets the groups; "(no group)" holds the others. In each month a person ' +
        'counts once, in the group they had at its end. For a caller who gets no figures per person (always while user ' +
        'names are switched off) it covers complete calendar months only (default: the last one) and shows groups with ' +
        `few active people together. ${COUNTS}`,
      {
        ...PERIOD,
        by_connector: { type: 'boolean', description: 'Also list the connectors each group used (default false).' },
      },
    ),
    tool('usage_trend', `Calls, errors and active users per day, week (starting Monday) or month. ${COUNTS}`, {
      ...PERIOD,
      interval: { type: 'string', enum: ['day', 'week', 'month'], description: 'Default day.' },
      connector: CONNECTOR,
      person: {
        type: 'string',
        description:
          'Only this person: e-mail address, or exact name. Refused where user names are switched off, and for a ' +
          'caller who may not use usage_by_person.',
      },
    }),
    tool(
      'usage_by_person',
      'Usage per person: name, e-mail, roles, group, calls, errors, active days, last active day, bulk days and, optionally, ' +
        'the connectors used. Where user names are switched off, it returns the figures without any of the identifying ' +
        'fields, and for complete calendar months only (default: the last one). Use it to group people by department with ' +
        'an org chart the user provides. This is personal ' +
        `data: put names in a report only when the user asks for them. ${COUNTS}`,
      {
        ...PERIOD,
        by_connector: { type: 'boolean', description: 'Also list the connectors each person used (default false).' },
        include_inactive: { type: 'boolean', description: 'Also list members without a call in the period (default true).' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'People to return (default 200).' },
        offset: { type: 'integer', minimum: 0, description: 'People to skip, for the next page.' },
      },
    ),
  ];
}

/** The sentence of the instructions about departments before there were groups, and the one that replaced it. */
export const USAGE_DEPARTMENTS_BEFORE =
  'AnythingMCP does not know departments: to report by department, take usage_by_person and group the ' +
  'people with the org chart the user provides.';
export const USAGE_DEPARTMENTS =
  'To report by department, take usage_by_group; without groups in this workspace, take usage_by_person and group the ' +
  'people with an org chart the user provides.';

export const USAGE_ANALYTICS_INSTRUCTIONS =
  'Usage Analytics reports how this AnythingMCP workspace is used: calls, errors and active users per connector, role, ' +
  'day and person. Start with usage_overview. It counts tool calls made through AnythingMCP only, not chats or seats of ' +
  `the AI client. ${USAGE_DEPARTMENTS} If a period starts before calls_stored_since, say that its earlier days have ` +
  'no figures. Never try to find out who an unnamed person is.';
