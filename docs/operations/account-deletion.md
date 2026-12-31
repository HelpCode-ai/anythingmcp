# Deleting an account

An account is deleted in three ways. All three remove the same things.

| Who | How |
|---|---|
| The person | Settings, "Delete account". |
| An administrator | Removes a member who belongs to no other workspace. A member of another workspace only loses this one and keeps the account. |
| An operator, on request | The command below. An account that signs in only through SSO has no button in the settings, so it goes this way. |

Deleting a workspace, a deprovisioning through SCIM and a removal from an identity provider's group do not delete an account.

## What goes

- The account with its sign-in data, memberships, roles and API keys, and the workspaces nobody else belongs to.
- The name and address stored when the person signed in from an MCP client (`oauth_user_profiles`).
- Invitations to the address that were used or have expired. An invitation that is still valid stays.
- AnythingMCP Cloud only: the licence site is asked to remove the name and address from its records. The request is stored in the same transaction, with the address encrypted, so it exists exactly when the account is gone. A failed request never brings the account back: it stays stored and is sent again with every run of the onboarding cron.

AnythingMCP Cloud keeps one thing: if the person had unsubscribed from tips and offers, a keyed hash of the address (`site_settings`, `marketing_opt_out:…`). A new account with the same address then starts unsubscribed, and the person can switch the emails on again under **Settings**. The hash does not contain the address, and its key is used for nothing else, so it cannot be matched with other records.

In a workspace that goes on, the address stays in the tool call records until their retention period ends.

Entries of the security log do not go at once. Those of a workspace that goes on stay there without the link to the person; the others are marked and deleted later where that is switched on ([`security-log.md`](./security-log.md)).

## Deleting an account on request

First make sure the request comes from the owner of the address, for example because it was sent from it. Then, inside the backend container:

```bash
docker exec -it <backend container> \
  node dist/src/users/delete-account.cli.js --user <email or account id> --operator <your name>
```

The command shows the account, the workspaces that go with it and those that stay, and asks before it deletes anything. `--yes` skips the question. It cannot be undone, except from a backup.

It refuses, and changes nothing, when

- the person is the only admin of a workspace with other members: make someone else admin first, or delete the workspace;
- a workspace that would go has a live subscription (Cloud): the customer cancels it first under **Settings → License**;
- several accounts share the address in different case: pass the id of the right one.

The security log gets one `ACCOUNT_DELETED_BY_OPERATOR` entry with the operator's name and the number of deleted workspaces, not with the person's address.

Never delete the row with SQL: the records that are not linked to it would stay.

## Requests that are still waiting

On Cloud the command ends with the number of requests the licence site has not confirmed. The same number in SQL:

```sql
SELECT count(*), min(updated_at) FROM site_settings WHERE key LIKE 'account_erasure:%';
```

A failure is logged as `Account erasure … failed`, without the address. A request that keeps waiting for more than a day means the licence site refuses or does not answer: check `LICENSE_SERVICE_TOKEN` and the site's log.
