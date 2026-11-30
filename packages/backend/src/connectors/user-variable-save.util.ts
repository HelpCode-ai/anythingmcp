import type { EditionService } from '../ee/licensing/edition.service';
import type { ConnectorsService } from './connectors.service';
import {
  type UserCredentialAuditContext,
  type UserCredentialStatus,
  type UserCredentialsService,
} from './user-credentials.service';
import { cleanUserVariables, userVariableCredentialsEnabled, userVariableNames } from './user-credential.util';

/**
 * Saving one user's own values of a connector's per-user variables, shared by
 * the dashboard route (PUT /api/connectors/:id/my-credential) and the connect
 * page (POST /auth/connect/:id/variables). Both have identified the user and
 * checked that they belong to the connector's workspace (and may see it);
 * this checks the rest, tries the values with the connection test and stores
 * them encrypted only when it passes.
 */

export interface SaveOwnVariablesDeps {
  connectorsService: Pick<ConnectorsService, 'testConnection'>;
  userCredentials?: Pick<UserCredentialsService, 'storeVariables' | 'status'>;
  edition?: Pick<EditionService, 'hasEnterprise'>;
}

export interface SaveOwnVariablesConnector {
  id: string;
  name: string;
  organizationId: string;
  credentialScope: string;
  config: unknown;
}

export type SaveOwnVariablesResult =
  | { ok: true; status: UserCredentialStatus }
  | {
      ok: false;
      /** `not_licensed` maps to a 403 on the API; everything else to a 400. */
      code: 'not_per_user' | 'not_licensed' | 'disabled' | 'invalid' | 'connection_test_failed';
      kind?: string;
      message: string;
    };

/**
 * A message with every value the user typed replaced: an API's error may echo
 * what it was sent, and the message travels back in a response, and on the
 * connect page in the address of a redirect.
 */
export function withoutTypedValues(message: string, values: Record<string, string>): string {
  let out = message;
  for (const value of Object.values(values)) {
    if (typeof value !== 'string' || value.length < 4) continue;
    out = out.split(value).join('[hidden]');
    const encoded = encodeURIComponent(value);
    if (encoded !== value) out = out.split(encoded).join('[hidden]');
  }
  return out;
}

export async function saveOwnUserVariables(
  deps: SaveOwnVariablesDeps,
  connector: SaveOwnVariablesConnector,
  userId: string,
  input: unknown,
  audit: UserCredentialAuditContext,
): Promise<SaveOwnVariablesResult> {
  const names = userVariableNames(connector.config);
  if (!deps.userCredentials || connector.credentialScope !== 'USER' || names.length === 0) {
    return { ok: false, code: 'not_per_user', message: 'This connector does not ask its users for values of their own.' };
  }
  if (!deps.edition || !(await deps.edition.hasEnterprise(connector.organizationId))) {
    return {
      ok: false,
      code: 'not_licensed',
      message: 'Per-user sign-in for connectors is available with AnythingMCP Enterprise.',
    };
  }
  if (!userVariableCredentialsEnabled()) {
    return { ok: false, code: 'disabled', message: 'Per-user values are switched off on this server.' };
  }
  const cleaned = cleanUserVariables(names, input);
  if ('error' in cleaned) return { ok: false, code: 'invalid', message: cleaned.error };
  const test = await deps.connectorsService.testConnection(connector.id, {
    userId,
    userVariables: cleaned.values,
  });
  if (!test.ok) {
    return {
      ok: false,
      code: 'connection_test_failed',
      kind: test.kind ?? 'error',
      message: withoutTypedValues(`These values did not work, so nothing was saved. ${test.message}`, cleaned.values),
    };
  }
  await deps.userCredentials.storeVariables(connector, userId, cleaned.values, audit);
  return { ok: true, status: await deps.userCredentials.status(connector.id, connector.organizationId, userId, names) };
}
