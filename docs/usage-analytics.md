# Usage Analytics over MCP

The **Usage Analytics** connector lets an AI client read how your AnythingMCP
workspace is used: calls, errors and active users per connector, tool, MCP
role, period and person. Ask Claude or ChatGPT for a monthly usage report and
it takes the numbers from here.

The connector is built in. It needs no credentials, sends no request to any
other service and cannot change anything. It is available on every Cloud plan,
where it does not count towards the connector limit, and in every self-hosted
edition.

## Add it

An administrator opens **Analytics** and clicks **Add connector** on the card
*Usage reports in your AI client*. The connector joins that administrator's
default MCP server; add it to other servers like any connector. There is one
per workspace.

Then ask your AI client, for example:

- "Write a report on our AnythingMCP usage in November, compared with October."
- "Which connectors does the Sales role use, and how intensively?"
- "Group the usage by department with the org chart I attached."

## Tools

| Tool | What it returns |
|---|---|
| `usage_overview` | Calls, errors, set-up and active users, calls per active user and people active on 15 or more days, compared with a second period (by default the one just before) |
| `usage_by_connector` | Calls, errors and active users per connector or per tool |
| `usage_by_role` | People, active users, calls and errors per MCP role, optionally split by connector |
| `usage_trend` | Calls, errors and active users per day, week or month |
| `usage_by_person` | **Personal data**: name, e-mail address, roles, calls, errors, active days and last active day per person, optionally with the connectors used |

Every tool takes `from` and `to` (`YYYY-MM-DD`, both included, UTC). The
default is the last 30 days; one call covers at most 366 days.

## Who can use it

| User | Access |
|---|---|
| Administrator of the workspace | All five tools |
| Member whose MCP role lists a tool of this connector | Only the tools the role lists |
| Any other member, also in a workspace without role limits | None |
| A connection without a user (static token, client credentials) | None |

To give someone the reports without names, allow every tool except
`usage_by_person` in **Settings → Roles**. For them, `usage_by_role` shows roles
with fewer than 5 people together in one row. This keeps names out of the
report. It is not full anonymity: a connector that only one person uses can
still point to that person.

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
- **Roles are the ones assigned today**, not those at the time of the calls.
  Someone with several roles counts in each of them.
- **AnythingMCP does not know departments.** To report by department, give the
  AI client your org chart: it groups the people `usage_by_person` returns.
- **Old calls are deleted** where a log retention applies. Every answer has
  `calls_stored_since`, and says so when a period starts earlier.

## Privacy

The tools return numbers only: how many calls, by whom, with which connector and
tool, and when. They never read or return what a call contained: no arguments, no
answers, no error texts and no user requests.

A report per person is employee data in most companies. Check with your data
protection officer, and the works council where there is one, before you share
it.

The audit log records that a usage tool was called, by whom and when, but not
its arguments or its answer, because more people can open the log than can use
these tools.

## API

Administrators only:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/usage-analytics/connector` | The connector of the workspace, or `null`. `needsOwner` is true when its owner is no administrator any more. |
| POST | `/api/usage-analytics/connector` | Add it, or take it over when `needsOwner` is true |
