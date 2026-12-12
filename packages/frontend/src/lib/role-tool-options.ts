/** One tool offered in the role tool picker (Settings → Roles → Manage tools). */
export interface RoleToolOption {
  id: string;
  name: string;
  connectorName: string;
}

interface ConnectorWithTools {
  name: string;
  tools?: Array<{ id: string; name: string; createdAt?: string | null }> | null;
}

/**
 * The picker's tools, taken from `GET /api/connectors`, which already returns
 * every connector with its tools. The page used to request
 * `GET /api/connectors/{id}/tools` once per connector; with about 100
 * connectors one page load hit the API's 100 requests per minute limit, the
 * loop failed and the picker showed no tools at all.
 *
 * Connectors keep the order of the list, and each connector's tools are newest
 * first, as the per-connector endpoint returned them.
 */
export function roleToolOptions(connectorList: ConnectorWithTools[]): RoleToolOption[] {
  const options: RoleToolOption[] = [];
  for (const connector of connectorList) {
    const tools = [...(connector.tools ?? [])].sort(
      (a, b) => toTime(b.createdAt) - toTime(a.createdAt),
    );
    for (const tool of tools) {
      options.push({ id: tool.id, name: tool.name, connectorName: connector.name });
    }
  }
  return options;
}

function toTime(value: string | null | undefined): number {
  const time = value ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? 0 : time;
}
