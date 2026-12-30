# Security log

The table `security_events` records who signed in, which sign-ins failed, and
changes that matter for access: roles, sessions, API keys, SSO and SCIM,
connections of AI clients, connectors added from a chat. It is separate from the
tool call log (`tool_invocations`). There is no page for it in the dashboard; it
is read with SQL during an investigation.

## What an entry holds

| Column | Content |
|---|---|
| `event`, `actor_type`, `created_at` | What happened, whether a user, the system or nobody known did it, and when (UTC). |
| `organization_id` | The workspace. Empty when none is known, for example a sign-in with an address that has no account. |
| `actor_user_id`, `target_user_id` | Who did it and whom it concerns. No name or email address. |
| `ip`, `user_agent` | Where the request came from, for most events. |
| `metadata` | Details of the event. Secrets are removed before writing. An address without an account is stored as a hash, never as the address. Names of identity providers and directory groups, and the user's id at the identity provider, can appear here. |
| `detached_at` | When the workspace was deleted; for an entry without a workspace, when the last account it points at was deleted. Otherwise empty. |

Deleting a workspace or an account does not delete its entries at once. The
database cuts the link and sets `detached_at`.

## How long entries are kept

| | Every entry | Entries of a deleted workspace |
|---|---|---|
| Cloud | 365 days | 28 days after the deletion |
| Self-hosted and dedicated instances | kept | kept |
| Setting | `SECURITY_EVENT_RETENTION_DAYS` | `SECURITY_EVENT_DETACHED_RETENTION_DAYS` |

- Both settings are whole numbers of days. `0` switches the rule off. A value
  that is not a whole number is reported in the log at start-up and the default
  applies.
- An update never starts deleting on a self-hosted server: nothing is deleted
  until you set a number. To apply the same periods as Cloud, set `365` and `28`
  and restart the backend. The first deletion follows ten minutes later, and
  what it deletes is gone except in your backups, so export what you need first.
- An entry is deleted when the first of the two periods ends.
- The 28 days leave time to look into abuse, for example a workspace deleted from
  a hijacked account, and two days of margin below 30.
- An account deleted while its workspace stays: the entries stay with the
  workspace, without the link to the person.

## The deletion job

The backend runs it ten minutes after it starts and then every six hours, in one
process (never in an MCP worker). It deletes 1,000 rows at a time with a short
pause, at most 500,000 rows per rule and run; the next run continues. The server
log gets the number of deleted entries, nothing about their content.

## Entries from before this version

The update marks older entries whose workspace is already gone. The time of that
deletion was not recorded, so `detached_at` is set to the time of the entry
itself, which is never later. Entries that never had a workspace (failed sign-ins
of unknown people) are not marked: only the first period applies to them. An
entry of someone who belonged to no workspace at that moment looks like one of a
deleted workspace and is treated as one.
