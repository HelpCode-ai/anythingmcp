# Retention of ended workspaces

AnythingMCP Cloud only (`DEPLOYMENT_MODE=cloud`). A self-hosted server never runs any of this.

The job counts the workspaces whose contract or trial ended longer ago than the retention period, and those a safety check holds back. **It only counts.** It deletes nothing, sends nothing to customers, and has no setting that would change that.

## The periods

| | Contract | Trial |
|---|---|---|
| Who | ever paid an invoice above zero, or accepted the data processing agreement online | everyone else, also a card trial that was never charged |
| Counts from | the day Stripe ended the last subscription | the latest expiry date known here or on the licence site, so an extended trial counts from its new end |
| Period | 28 days | 60 days |

A workspace that never had a licence is not looked at. That includes the new, empty
workspace of an account whose last workspace was deleted: it is made at the next sign-in, without a
free trial (`packages/backend/src/license/workspace-without-trial.ts`).

## The safety check

For every workspace without an active licence, the job asks the licence site (`POST /api/license/contract-facts`, with `LICENSE_SERVICE_TOKEN`) for its payments and its contract end. A workspace is held back when one of these is true:

| Reason in the log | Meaning |
|---|---|
| `payment` | It has a payment that is live, past due or processing. |
| `payment_same_address` | Someone pays with the address of one of its people, or of its licence. |
| `payment_unclear` | Its licence names a subscription Stripe does not have. |
| `manual_licence` | Its paid plan was issued by hand, without a subscription: no reliable end date. |
| `no_end_date` | The end of the contract or trial is not known. |
| `member_of_paying_workspace` | One of its people also belongs to a workspace that pays. |
| `internal` | One of its people has an address of `WORKSPACE_RETENTION_INTERNAL_DOMAINS`. |
| `keep_list` | It is on the keep list, see below. |

Without an answer from the licence site a workspace is counted as unanswered, never as due.

## Settings

| Variable | |
|---|---|
| `WORKSPACE_RETENTION_COUNT` | `on` runs the count once a day, the first time 20 minutes after a start. Anything else: the job is off. |
| `WORKSPACE_RETENTION_INTERNAL_DOMAINS` | Mail domains of our own people, separated by commas. Default: `anythingmcp.com,helpcode.ai`. |

The log gets numbers only. A day on which far more workspaces become due than in the week before is logged as an error.

## The command

Inside the backend container, whether or not the job is on:

```bash
# Count now; --ids also lists the workspaces the rule would hit
node dist/src/workspace-retention/workspace-retention.cli.js count --ids

# Exempt a workspace until a day (included), or move that day
node dist/src/workspace-retention/workspace-retention.cli.js keep <workspace id> \
  --until 2027-06-30 --reason "moved to its own server" --operator <name>

# The keep list, the next to end first
node dist/src/workspace-retention/workspace-retention.cli.js list
```

An exemption always has an end, at most two years ahead. To end one early, set `--until` to a day in the past. The daily count reports how many end within 14 days. The list is the table `workspace_keep_list`; it goes with the workspace.
