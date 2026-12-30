# Usage Analytics over MCP

The **Usage Analytics** connector lets an AI client read how your AnythingMCP
workspace is used: calls, errors and active users per connector, tool, MCP
role, period and person. Ask Claude or ChatGPT for a monthly usage report and
it takes the numbers from here.

The connector is built in. It needs no credentials, sends no request to any
other service and cannot change anything. It is available on every Cloud plan,
where it does not count towards the connector limit, and in every self-hosted
edition. It works the same way on Cloud and self-hosted.

## Switch it on

Usage reports are **off** in every workspace until an administrator switches
them on, on the card *Usage reports* of the **Analytics** page:

| Switch | Default | While it is off |
|---|---|---|
| **Usage reports** | Off | Nobody gets a figure, administrators included: the tools are hidden and refuse to run, and the connector cannot be added |
| **User names** | Off | No answer has a name or an e-mail address. `usage_by_person` lists "Person 1", "Person 2" and so on with their figures only, `usage_trend` refuses `person`, and small roles are shown together for administrators too |

Both are off by default because a report about people is employee data. A
workspace that needs only totals never has to show a name.

A switch works at once. Switching usage reports off also switches user names
off, so they do not come back unasked. Every change is written to the security
log (`USAGE_ANALYTICS_SETTINGS_CHANGED`) with the old and the new state and the
administrator who made it.

The switches cover the reports described here. The call log and the other
panels of the Analytics page follow
[member visibility](operations/member-visibility.md).

## Add it

With usage reports on, an administrator clicks **Add connector** on the same
card. The connector joins that administrator's
default MCP server; add it to other servers like any connector. There is one
per workspace.

Then ask your AI client, for example:

- "Write a report on our AnythingMCP usage in November, compared with October."
- "Which connectors does the Sales role use, and how intensively?"
- "Group the usage by department with the org chart I attached."

## Tools

| Tool | What it returns |
|---|---|
| `usage_overview` | Calls, errors, set-up and active users, calls per active user, people active on 15 or more days and bulk use, compared with a second period (by default the one just before) |
| `usage_by_connector` | Calls, errors and active users per connector or per tool |
| `usage_by_role` | People, active users, calls and errors per MCP role, optionally split by connector |
| `usage_trend` | Calls, errors and active users per day, week or month, optionally for one connector or one person (`person`: e-mail address or exact name) |
| `usage_by_person` | **Personal data**: name, e-mail address, roles, calls, errors, active days, last active day and bulk days per person, optionally with the connectors used. Without names while **User names** is off |

Every tool takes `from` and `to` (`YYYY-MM-DD`, both included, UTC). The
default is the last 30 days; one call covers at most 366 days.

## Who can use it

| User | Access |
|---|---|
| Administrator of the workspace | All five tools |
| Member whose MCP role lists a tool of this connector | Only the tools the role lists |
| Any other member, also in a workspace without role limits | None |
| A connection without a user (static token, client credentials) | None |

This applies while usage reports are switched on. Choosing one `person` in
`usage_trend` needs access to `usage_by_person` as well.

To give one group the reports with names and another without, switch user names
on and, for the second group, allow every tool except
`usage_by_person` in **Settings → Roles**. For them, `usage_by_role` shows roles
with fewer than 5 people together in one row. This keeps names out of the
report. It is not full anonymity, also not with user names switched off: a
connector that only one person uses, or one that has a person's name as its own
name, can still point to that person.

Two things to know about roles:

- A member who has a role can use only the tools their roles list. Add the
  usage tools to a role the member already has. A new role that lists nothing
  else would, for a member without any role, replace access to everything else.
- Members without a role keep the tools they had. Allowing usage tools in a
  role does not switch a workspace to role limits.

The connector works only while its owner is an administrator, because an owner
can edit the tools of a connector. When the owner loses that role, another
administrator clicks **Take over** on the card. This creates the tools again, so
roles have to allow them again.

[Member visibility](operations/member-visibility.md) controls the dashboard and
the REST API, not these tools: a role that lists them shows workspace-wide
numbers to its members in the *Restricted* mode too.

## What the numbers mean

- **A call is one tool call made through AnythingMCP.** Chats, messages, seats
  and costs of the AI client are not in here. One question can lead to ten
  calls or to none.
- **Compare groups by calls per active user**, not by total calls.
- **Bulk use** is more than 300 calls by one person on one day, usually an
  automated job. Look at it before you call a rise in calls a rise in use.
- **Roles are the ones assigned today**, not those at the time of the calls.
  Someone with several roles counts in each of them.
- **AnythingMCP does not know departments.** To report by department, give the
  AI client your org chart: it groups the people `usage_by_person` returns.
- **Old calls are deleted** where a log retention applies: on Cloud after 90
  days. A self-hosted server deletes none by itself. Every answer has
  `calls_stored_since`, and says so when a period starts earlier.

## Privacy

The tools return numbers only: how many calls, by whom, with which connector and
tool, and when. They never read or return what a call contained: no arguments, no
answers, no error texts and no user requests.

A report per person is employee data in most companies. Check with your data
protection officer, and the works council where there is one, before you switch
user names on. The reports are computed from the call log when someone asks for
them; AnythingMCP stores no copy of them. An AI client that reads a report
processes it under its own terms.

The audit log records that a usage tool was called, by whom and when, but not
its arguments or its answer, because more people can open the log than can use
these tools.

## API

Administrators only:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/usage-analytics/settings` | The two switches: `{ "enabled": false, "names": false }` |
| PUT | `/api/usage-analytics/settings` | Set both. `names` is stored as `false` while `enabled` is `false`. |
| GET | `/api/usage-analytics/connector` | The connector of the workspace, or `null`. `needsOwner` is true when its owner is no administrator any more. |
| POST | `/api/usage-analytics/connector` | Add it, or take it over when `needsOwner` is true. 409 while usage reports are off. |
