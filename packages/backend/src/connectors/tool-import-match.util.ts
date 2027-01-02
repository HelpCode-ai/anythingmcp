/**
 * Which existing tool of a connector each tool of an import stands for.
 *
 * The name is unique per connector, method and path are not: many APIs answer
 * several tools on one address (a text message, a template and an e-mail all
 * sent with `POST /messages`). Method and path therefore only identify a tool
 * when nothing else uses them; taken on their own they made an import write a
 * new tool over an unrelated one.
 */

/**
 * - `name`: hand-written definitions (JSON). The author chose the name, so the
 *   name is the identity: a new name is always a new tool.
 * - `add`: requests added one by one (cURL, HAR), named by us from method and
 *   path.
 * - `spec`: a full description of the API (OpenAPI, WSDL, GraphQL, gRPC,
 *   Postman, MCP, OData), where a renamed operation must keep its tool.
 */
export type ImportMatchMode = 'name' | 'add' | 'spec';

export interface MatchableTool {
  id: string;
  name: string;
  operationId?: string | null;
  endpointMapping?: unknown;
  deprecatedAt?: Date | null;
  origin?: string | null;
}

export interface ImportedTool {
  name: string;
  operationId?: string | null;
  endpointMapping?: unknown;
}

/** `METHOD path`, or null for a tool without an address (static text). */
function endpointKey(mapping: unknown): string | null {
  const em = mapping as { method?: unknown; path?: unknown } | null | undefined;
  return em?.method && em?.path ? `${String(em.method).toUpperCase()} ${String(em.path)}` : null;
}

/**
 * The existing tool for each imported one, by position; null means "create".
 * An existing tool is given out once.
 *
 * The rules run one after the other over the whole import, strongest first, so
 * an entry that fits a tool exactly is never robbed of it by an earlier entry
 * that fits it loosely:
 *   1. same operationId
 *   2. same name on the same method and path
 *   3. same method and path, when exactly one existing and one imported tool
 *      have them (retired tools only count when no live one does)
 *   4. same name
 * Mode `name` uses rule 4 alone. In mode `add`, rule 3 only takes a tool known
 * to be the user's: adding a request must not turn a catalog tool into another
 * one (rows from before the `origin` column may be the catalog's).
 */
export function matchImportedTools<T extends MatchableTool>(
  existing: T[],
  imported: ImportedTool[],
  mode: ImportMatchMode,
): Array<T | null> {
  const result: Array<T | null> = imported.map(() => null);
  const claimed = new Set<string>();
  const pass = (find: (tool: ImportedTool) => T | undefined) => {
    imported.forEach((tool, i) => {
      if (result[i]) return;
      const match = find(tool);
      if (!match || claimed.has(match.id)) return;
      claimed.add(match.id);
      result[i] = match;
    });
  };

  const byName = new Map(existing.map((t) => [t.name, t]));
  if (mode !== 'name') {
    const byOperationId = new Map<string, T>();
    const byEndpoint = new Map<string, T[]>();
    for (const t of existing) {
      if (t.operationId) byOperationId.set(t.operationId, t);
      const key = endpointKey(t.endpointMapping);
      if (key) byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), t]);
    }
    const importedPerEndpoint = new Map<string, number>();
    for (const t of imported) {
      const key = endpointKey(t.endpointMapping);
      if (key) importedPerEndpoint.set(key, (importedPerEndpoint.get(key) ?? 0) + 1);
    }

    pass((tool) => (tool.operationId ? byOperationId.get(tool.operationId) : undefined));
    pass((tool) => {
      const named = byName.get(tool.name);
      const key = endpointKey(tool.endpointMapping);
      return key && named && endpointKey(named.endpointMapping) === key ? named : undefined;
    });
    pass((tool) => {
      const key = endpointKey(tool.endpointMapping);
      if (!key || importedPerEndpoint.get(key) !== 1) return undefined;
      const all = byEndpoint.get(key) ?? [];
      const live = all.filter((t) => !t.deprecatedAt);
      const candidates = live.length > 0 ? live : all;
      if (candidates.length !== 1) return undefined;
      return mode === 'add' && candidates[0].origin !== 'user' ? undefined : candidates[0];
    });
  }
  // By name last: a static tool has no address to match on, and without this a
  // re-import tried to create it again and hit the unique name.
  pass((tool) => byName.get(tool.name));
  return result;
}
