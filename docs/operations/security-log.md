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

- These periods apply once deleting is switched on (see below). Until then
  nothing is deleted, on Cloud as well.
- Both settings are whole numbers of days. `0` switches the rule off. A value
  that is not a whole number is reported in the log at start-up and the default
  applies.
- An update never starts deleting on a self-hosted server: it needs a number of
  days and the mode `delete`, and neither is set by default.
- An entry is deleted when the first of the two periods ends.
- The 28 days leave time to look into abuse, for example a workspace deleted from
  a hijacked account, and two days of margin below 30.
- An entry belongs to its workspace. When the workspace is deleted, its entries
  go with it, also those of people whose account goes on.
- An account deleted while its workspace stays: the entries stay with the
  workspace, without the link to the person. It makes no difference whether the
  person, an administrator or an operator deleted the account
  ([`account-deletion.md`](./account-deletion.md)).
- `ACCOUNT_DELETED_BY_OPERATOR`, the record that an operator deleted an account,
  names neither the person nor a workspace. It is the proof of the deletion, so
  only the first period applies to it, never the second.

## The deletion job

The backend runs it ten minutes after it starts and then every six hours, in one
process (never in an MCP worker). `SECURITY_EVENT_RETENTION_MODE` decides what a
run does:

| Mode | A run |
|---|---|
| `count` (default, also for any other value) | Logs how many entries each period would delete. Deletes nothing. |
| `delete` | Deletes them, 1,000 rows at a time with a short pause, and logs how many. |

The server log gets numbers only, nothing about the content of an entry. In mode
`count` a line appears after every run, also when nothing is due:

```
Security log retention, counting only: would delete 12 event(s) of workspaces or accounts deleted more than 28d ago, 0 other event(s) older than 365d
```

### Switching it on and off

1. Set the periods. To use the same as Cloud: `SECURITY_EVENT_RETENTION_DAYS=365`
   and `SECURITY_EVENT_DETACHED_RETENTION_DAYS=28`. On Cloud they are the default.
2. Restart the backend, wait ten minutes, and compare the numbers in the log with
   what you expect.
3. Make a backup, or export what you need: what is deleted exists only there.
4. Set `SECURITY_EVENT_RETENTION_MODE=delete` and restart the backend. The first
   deletion follows ten minutes later.

To stop deleting, remove the line (or set `count`) and restart. A run that is
under way stops after its current batch when the backend shuts down.

### The limit per run

When more than 10,000 entries are due in one run, for both periods together, the
run deletes nothing and logs an error with the numbers. A run every six hours
normally has a few hundred, so a number that high points to a wrong clock, a
wrong setting or wrongly marked entries. It is the same when a large backlog is
due for a good reason, for example on a server that has collected entries for
years: check the numbers, set `SECURITY_EVENT_RETENTION_MAX_ROWS` above them for
that one run, and remove it again.

## Entries from before this version

The time a workspace or account was deleted was not recorded before, so the
update sets `detached_at` on older entries only where it is certain that their
account or workspace is gone, and uses the time of the entry itself, which is
never later than the deletion.

An empty workspace column is not enough: most kinds of entries were also written
for people who belonged to no workspace at that moment. An entry is marked when
its account is empty although no version ever wrote that kind of entry without
one (or, for an extended trial, without its workspace). Everything else stays
unmarked, and only the first period applies to it: failed sign-ins of unknown
people, entries whose account still exists, and every kind of entry that is not
on the list in the migration.
