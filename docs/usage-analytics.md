# Usage Analytics

See how your AnythingMCP workspace is used, in two ways with the same numbers:

- the [report page](#report-page) of the dashboard, with filters and a CSV
  export, for administrators;
- the **Usage Analytics** connector, for reports from your AI client.

An administrator can [switch both off](#the-two-switches), and decides whether
they show user names.

The connector lets an AI client read calls, errors and active users per
connector, tool, MCP role, period and person. Ask Claude or ChatGPT for a monthly usage report and
it takes the numbers from here.

The connector is built in. It needs no credentials, sends no request to any
other service and cannot change anything. On Cloud it does not count towards the
connector limit.

The report page and the connector are available on every Cloud plan and in every
self-hosted edition, and work the same way on both.

## The two switches

An administrator sets both on the card *Usage reports* of the **Analytics**
page. What an administrator chose always counts. Until then:

| Where | Usage reports | User names |
|---|---|---|
| Self-hosted | On | Off |
| Cloud, workspace created on or after 1 January 2027 (Central European Time) | On | Off |
| Cloud, workspace created before that | Off | Off |
| Any server with `USAGE_REPORTS_DEFAULT=off` | Off | Off |

`USAGE_REPORTS_DEFAULT` is a [variable of the backend](deployment.md#environment-variables)
for whoever runs the server. `off` switches the reports off until an
administrator of the workspace switches them on; `on` is the same as not setting
it, and any other value counts as `off`. It applies from the next start. A
connector that `off` has hidden stays paused when the variable is removed, until
an administrator switches it on again on the connector page.

| Switch | While it is off |
|---|---|
| **Usage reports** | The report page and its export are closed, the tools are hidden and refuse to run, for administrators too, and the connector cannot be added or switched on |
| **User names** | No answer has the name or e-mail address of a user. `usage_by_person` lists "Person 1", "Person 2" and so on with their figures only, for [complete months](#roles-without-figures-per-person), `usage_trend` refuses `person`, the report page has no filter for people, and `usage_by_role` works [without figures per person](#roles-without-figures-per-person) for administrators too |

"On" opens the report page for administrators and for nobody else. The connector
exists only after an administrator [adds it](#add-the-connector), and other
members need an MCP role that lists its tools. User names are off by default because a report about people is
employee data. A workspace that needs only totals never has to show a user's
name.

If the stored setting cannot be read, both count as off.

A switch works at once. Switching usage reports off also switches user names
off, so they do not come back unasked. Every change is written to the security
log (`USAGE_ANALYTICS_SETTINGS_CHANGED`) with the old and the new state and the
administrator who made it.

**Names of connectors, tools and roles are shown as you wrote them**, also with
user names off. Only an e-mail address in one is replaced by
"(e-mail address)". A connector called "CRM Jane Doe" names Jane Doe.

The switches cover the reports described here, nothing else. The call log and
the other panels of the Analytics page show calls by user name whatever the
switches say; who can open them follows
[member visibility](operations/member-visibility.md).

## Report page

**Analytics → Report**, for administrators of the workspace only. Choose a
period (at most 366 days), people and connectors. The page shows the calls,
failed calls and active users of that choice, a chart, and a table:

| Rows | Columns |
|---|---|
| By person | Name, e-mail address, calls, failed calls, active days |
| By connector | Connector, calls, failed calls, active users |
| In detail | Day, person, connector, calls, failed calls |

**Export** downloads every row of the chosen table as CSV, with commas or, for
Excel where the decimal sign is a comma, with semicolons. An export holds at
most 50,000 rows; a larger one is refused, not cut. A name that a spreadsheet
would run as a formula gets an apostrophe before it, and a line break in a name
becomes a space. Every export is written to the security log
(`USAGE_REPORT_EXPORTED`) with the administrator, the period, the kind of table
and the number of rows and filters; when that is not possible, there is no file.
Opening the page is written there as well (`USAGE_REPORT_VIEWED`), at most once
an hour per administrator without names and once with names.

While **User names** is off, the list of people shows "Person 1", "Person 2" and
so on, covers [complete calendar months](#roles-without-figures-per-person) only
and cannot be limited to connectors, and the detailed table has no person. The
numbers are those of `usage_by_person`. For several connectors together, the
page does not say how many people were active: compared with each connector
alone, that would show which connectors belong to the same person.

A report during which a switch was changed, or the administrator lost that role,
is refused.

The overview on the Analytics page counts the same way: whole UTC days, and a
timeout is a failed call. Its *Last 24 hours* figures are a moving window.

## Add the connector

With usage reports on, an administrator clicks **Add connector** on the card
*Usage reports*. The connector joins that administrator's
default MCP server; add it to other servers like any connector. There is one
per workspace. Exports leave it out and imports skip it, so after a move to
another server an administrator adds it there again.

Then ask your AI client, for example:

- "Write a report on our AnythingMCP usage in November, compared with October."
- "Which connectors does the Sales role use, and how intensively?"
- "Group the usage by department with the org chart I attached."

## Tools of the connector

| Tool | What it returns |
|---|---|
| `usage_overview` | Calls, errors, set-up and active users, calls per active user, people active on 15 or more days and bulk use, compared with a second period (by default the one just before) |
| `usage_by_connector` | Calls, errors and active users per connector or per tool |
| `usage_by_role` | People, active users, calls and errors per MCP role, optionally split by connector |
| `usage_trend` | Calls, errors and active users per day, week or month, optionally for one connector or one person (`person`: e-mail address or exact name) |
| `usage_by_person` | **Personal data**: name, e-mail address, roles, calls, errors, active days, last active day and bulk days per person, optionally with the connectors used. Without names while **User names** is off |

Every tool takes `from` and `to` (`YYYY-MM-DD`, both included, UTC). The
default is the last 30 days; one call covers at most 366 days and ends tomorrow
at the latest.

## Who can use the connector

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
`usage_by_person` in **Settings → Roles**. For them, `usage_by_role` works
without figures per person, as described next.

### Roles without figures per person

A caller who may not see figures per person, and everybody while user names are
off, gets a coarser role report, so that a role does not stand for one person:

- Each person counts once, in the smallest of their roles.
- It covers complete calendar months, by default the last one.
- Roles with fewer than 5 **active** people in a month of the period are shown
  together, with the next smallest role if they are still too few.
- `by_connector` lists only connectors that at least 5 people of the role used,
  with their share of the role's calls to the nearest 5 percent, and none for
  the roles shown together.
- Where calls are deleted, a month is refused from the day before the deletion
  reaches its first day, because it then loses a day of calls every day: on
  Cloud after 89 days by default. A self-hosted server deletes no calls by
  itself. **If you delete them with your own job, set
  `INVOCATION_RETENTION_DAYS` to its number of days** in the environment of the
  backend. On a self-hosted server the variable starts no deletion; it only
  tells the reports about yours.

This makes it hard to single out a person. It does not make the reports
anonymous:

- A connector, a tool or a day that only one person used shows that person's figures in
  `usage_by_connector` and `usage_trend`, without saying who it was. Someone who
  knows who works with that connector knows it.
- `usage_by_person` with user names off still lists the figures of each person,
  without a name. It covers complete calendar months only, by default the last
  one, so that nobody can be followed from day to day. "Person 1" is only a rank
  in one answer, but the figures themselves can tell which rows of two answers
  belong to the same person, and someone who knows how a colleague works may
  recognize them.
- When someone changes role between two reports, their figures move with them.
  Leaving the workspace, being deactivated and deleting the account do the same.
- In a workspace with fewer than 5 active people, all of them are one group.

Two things to know about roles:

- A member who has a role can use only the tools their roles list. Add the
  usage tools to a role the member already has. A new role that lists nothing
  else would, for a member without any role, replace access to everything else.
- Members without a role keep the tools they had. Allowing usage tools in a
  role does not switch a workspace to role limits.

The connector works only while its owner is an administrator, because an owner
can edit the tools of a connector. When the owner loses that role, another
administrator clicks **Take over** on the card. This sets the tools and the
settings of the connector back to how they ship, and roles have to allow the
tools again. The calls in the log stay. Adding the connector and taking it over
are written to the security log (`USAGE_ANALYTICS_CONNECTOR_ADDED`,
`USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER`).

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
  Someone with several roles counts in each of them, except in the report
  [without figures per person](#roles-without-figures-per-person).
- **People who left** are listed as "Former member", without a name or address.
- **AnythingMCP does not know departments.** To report by department, give the
  AI client your org chart: it groups the people `usage_by_person` returns.
- **Old calls are deleted** where a log retention applies: on Cloud after 90
  days. A self-hosted server deletes none by itself. Every answer has
  `calls_stored_since`, and says so when a period starts earlier.
- **One report at a time.** A workspace computes one report query at a time, and
  each may take 5 seconds. A report that has to wait too long, or takes too
  long, is refused with a message: try again, or choose a shorter period. So is
  one during which a switch or the access of the caller was changed.

## Privacy

The report page and the tools return numbers only: how many calls, by whom, with which connector and
tool, and when. They never read or return what a call contained: no arguments, no
answers, no error texts and no user requests.

A report per person is employee data in most companies. Check with your data
protection officer, and the works council where there is one, before you switch
user names on. The reports are computed from the call log when someone asks for
them; AnythingMCP stores no copy of them. An AI client that reads a report
processes it under its own terms.

The audit log records that a usage tool was called, by whom and when, also for a
test run on the connector page. It does not store the arguments or the answer,
because more people can open the log than can use these tools.

## API

Administrators only:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/usage-analytics/settings` | The two switches: `{ "enabled": true, "names": false }` |
| PUT | `/api/usage-analytics/settings` | Set both. `names` is stored as `false` while `enabled` is `false`. |
| GET | `/api/usage-analytics/report` | The report page. `from`, `to`, `view` (`person`, `connector`, `detail`), `people` and `connectors` (ids, comma-separated, at most 100), `limit` (at most 200), `offset`. `view=person` without user names takes complete calendar months only. 409 while usage reports are off. |
| GET | `/api/usage-analytics/report/options` | The connectors and people to filter by |
| GET | `/api/usage-analytics/report/export` | All rows as CSV. The filters above and `separator` (`comma`, `semicolon`) |
| GET | `/api/usage-analytics/connector` | The connector of the workspace, or `null`. `needsOwner` is true when its owner is no administrator any more. |
| POST | `/api/usage-analytics/connector` | Add it, or take it over when `needsOwner` is true. 409 while usage reports are off. |
| PUT | `/api/connectors/{id}` | `isActive: true` for this connector answers 409 while usage reports are off. |
