# Usage Analytics

See how your AnythingMCP workspace is used, in two ways with the same numbers:

- the [report page](#report-page) of the dashboard, with filters and a CSV
  export, for administrators;
- the **Usage Analytics** connector, for reports from your AI client.

An administrator can [switch both off](#the-two-switches), and decides whether
they show user names.

The connector lets an AI client read calls, errors and active users per
connector, tool, MCP role, group of people, period and person. Ask Claude or ChatGPT for a monthly usage report and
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
| **User names** | No answer has the name or e-mail address of a user. `usage_by_person` lists "Person 1", "Person 2" and so on with their figures only, for [complete months](#roles-and-groups-without-figures-per-person), `usage_trend` refuses `person`, the report page has no filter for people or groups, and `usage_by_role` or `usage_by_group` works [without figures per person](#roles-and-groups-without-figures-per-person) for administrators too |

"On" opens the report page for administrators and for nobody else. The connector
exists only after an administrator [adds it](#add-the-connector), and other
members need an MCP role that lists its tools. User names are off by default because a report about people is
employee data. A workspace that needs only totals never has to show a user's
name.

If the stored setting cannot be read, both count as off.

The card also has a choice, *Report without figures per person*: by MCP role
(the default) or [by group of people](#groups-of-people). It says which of the
two reports [readers without figures per person](#roles-and-groups-without-figures-per-person)
get. A change counts from the current calendar month (UTC) on. After you choose
groups, the first report by group comes when that month is over; earlier months
keep the report they had. If the stored choices are damaged, readers without
figures per person get neither report until an administrator chooses again;
months before that choice stay closed to them.

A switch works at once. Switching usage reports off also switches user names
off, so they do not come back unasked. Every change is written to the security
log (`USAGE_ANALYTICS_SETTINGS_CHANGED`) with the old and the new state and the
administrator who made it, also a change of that choice.

**Names of connectors, tools, roles and groups are shown as you wrote them**, also with
user names off. Only an e-mail address in one is replaced by
"(e-mail address)". A connector called "CRM Jane Doe" names Jane Doe.

The switches cover the reports described here, nothing else. The call log and
the other panels of the Analytics page show calls by user name whatever the
switches say; who can open them follows
[member visibility](operations/member-visibility.md).

## Groups of people

A group is a label for usage reports, usually a department. It gives no access
to anything: that is what [MCP roles](sso.md) are for. An administrator sets
the groups up in **Settings → Users**, on the card *Groups for usage reports*,
which is there while usage reports are on or groups exist:

- add, rename and delete groups (at most 500, names of at most 80 characters);
- choose the group of one person in the dialog that edits the member;
- import groups for many people from a CSV file (UTF-8) with two columns, e-mail
  address and group, separated by commas or semicolons:

  ```csv
  email,group
  ada@example.com,Sales
  ben@example.com,Purchasing
  ```

  A first line without an e-mail address is skipped as the names of the columns.
  The page first shows that line and what the file would change. The import creates groups
  that do not exist yet, but no accounts: an address of nobody in the workspace is skipped.
  An empty group takes the person out of their group, and people who are not in
  the file keep theirs. A file holds at most 5,000 rows. When a line is unclear,
  nothing is imported and the message names the line.

A person is in one group at a time, or in none.

**A change counts from the current calendar month (UTC).** For each month a
person counts in the group they had at its end. Reports on earlier months stay
as they are when somebody changes group, the group is deleted or the membership
is deactivated. A new name applies to every report. Creating a group with the
name of a deleted one brings that group back.

**Removing somebody from the workspace can change old reports by group:**

- Somebody who belongs to no other workspace loses their account with it. Their
  calls then count as made without a user, and their groups are deleted.
- Somebody who keeps an account counts in an earlier month only when they made
  calls in it: then their calls stay in their group, otherwise the group has one
  person less.

To keep them as they are, deactivate the member instead. The report by role
always uses the roles and members of today.

While user names are on, a change can also apply to **all earlier months**, for
example when you set up the groups for the first time. It then replaces the
groups these people had before. While names are off this is refused: two reports
on the same month, before and after, would show the figures of the person who
moved. With names on, that holds for readers without figures per person too:
who has seen the old report and compares it with the new one can work out the
figures of the person you moved.

**While usage reports are off, nothing is added.** You can still rename and
delete groups, move people who are in one to another, and take them out.

One change is saved at a time. A second one at the same moment is refused with a
message: try again.

Every change is written to the security log (`USAGE_GROUPS_CHANGED`) with the
administrator, the action, the id of the group, the number of people and whether
the change applied to all earlier months. Names of groups and people are not in it.

**How long groups are kept.** Once a day AnythingMCP deletes what no report needs
any more:

- the earlier groups of a person, once the calls of the months they applied to
  have been deleted. The group they are in stays. Where calls are never deleted, as on
  a self-hosted server by default, earlier groups stay too, back to the month of
  the oldest stored call;
- all groups of somebody who is no longer a member, once no call of theirs is
  stored in this workspace;
- a deleted group, once nobody was in it in a month that is left.

Deleting an account or the workspace deletes its groups at once. For months
without a stored call, a report with user names on can afterwards show another
group for a person and other numbers of people per group.

## Report page

**Analytics → Report**, for administrators of the workspace only. Choose a
period (at most 366 days), people, groups and connectors. The page shows the calls,
failed calls and active users of that choice, a chart, and a table:

| Rows | Columns |
|---|---|
| By person | Name, e-mail address, group at the end of the period, calls, failed calls, active days |
| By group | Group, people, active users, calls, failed calls, average active days per active user |
| By connector | Connector, calls, failed calls, active users |
| In detail | Day, person, connector, calls, failed calls |

Everything about groups appears once the workspace has one. A filter for a group
counts the calls people made while they were in it.

**Export** downloads every row of the chosen table as CSV, with commas or, for
Excel where the decimal sign is a comma, with semicolons. An export holds at
most 50,000 rows; a larger one is refused, not cut. A name that a spreadsheet
would run as a formula gets an apostrophe before it, and a line break in a name
becomes a space. Every export is written to the security log
(`USAGE_REPORT_EXPORTED`) with the administrator, the period, the kind of table
and the number of rows and filters; when that is not possible, there is no file.
By group, the column `active_days` of the file is the sum over the people of the
group; divide it by `active_users` for the average the page shows.
Opening the page is written there as well (`USAGE_REPORT_VIEWED`), at most once
an hour per administrator without names and once with names.

While **User names** is off, the list of people shows "Person 1", "Person 2" and
so on, covers [complete calendar months](#roles-and-groups-without-figures-per-person) only
and cannot be limited to connectors, and the detailed table has no person. The
table by group follows the same rules, and is there only for months in which the
workspace [reports by group](#the-two-switches). The numbers are those of
`usage_by_person` and `usage_by_group`. For several connectors together, the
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
- "Compare the departments in November by calls per active user."

## Tools of the connector

| Tool | What it returns |
|---|---|
| `usage_overview` | Calls, errors, set-up and active users, calls per active user, people active on 15 or more days and bulk use, compared with a second period (by default the one just before) |
| `usage_by_connector` | Calls, errors and active users per connector or per tool |
| `usage_by_role` | People, active users, calls and errors per MCP role, optionally split by connector |
| `usage_by_group` | People, active users, calls, errors and average active days per [group of people](#groups-of-people), optionally split by connector |
| `usage_trend` | Calls, errors and active users per day, week or month, optionally for one connector or one person (`person`: e-mail address or exact name) |
| `usage_by_person` | **Personal data**: name, e-mail address, roles, group, calls, errors, active days, last active day and bulk days per person, optionally with the connectors used. Without names while **User names** is off |

Every tool takes `from` and `to` (`YYYY-MM-DD`, both included, UTC). The
default is the last 30 days; one call covers at most 366 days and ends tomorrow
at the latest.

## Who can use the connector

| User | Access |
|---|---|
| Administrator of the workspace | All six tools |
| Member whose MCP role lists a tool of this connector | Only the tools the role lists |
| Any other member, also in a workspace without role limits | None |
| A connection without a user (static token, client credentials) | None |

This applies while usage reports are switched on. Choosing one `person` in
`usage_trend` needs access to `usage_by_person` as well.

A connector added before `usage_by_group` existed gets the tool with the update of
AnythingMCP. Roles have to allow it like any other tool.

To give some readers the reports with names and others without, switch user names
on and, for the second kind of reader, allow every tool except
`usage_by_person` in **Settings → Roles**. For them, `usage_by_role` or
`usage_by_group` works without figures per person, as described next.

### Roles and groups without figures per person

A caller who may not see figures per person, and everybody while user names are
off, gets a coarser report, so that a role or a group does not stand for one
person:

- For each month they get one report, by role or by group, as chosen on the
  Analytics page. The other one is refused. With both, a role and a group that
  share all people but one could be subtracted down to that person. A month
  keeps the choice it had, so changing it later opens no second report on the
  same month, and a period must not mix the two.
- Each person counts once: in the smallest of their roles, or in each month in
  the group they had at its end.
- It covers complete calendar months, by default the last one.
- Roles or groups with fewer than 5 **active** people in a month of the period
  are shown together, with the next smallest one if they are still too few.
- `by_connector` lists only connectors that at least 5 people of the role or
  group used, with their share of its calls to the nearest 5 percent, and none
  for those shown together.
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
  In the report by group a deleted account does this, and a change of groups for
  [all earlier months](#groups-of-people).
- With the report by group, `usage_by_person` without names can show which
  "Person" rows make up a small group: figures that add up to those of the group
  belong together. "Person 7" is then one of 5 people instead of one of 24. Nobody
  is named.
- An administrator can switch user names on, read both reports with figures per
  person, and switch them off again. The changes are in the security log.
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
  [without figures per person](#roles-and-groups-without-figures-per-person).
  Groups are the ones of each month. Someone who changed group in the period
  counts as a person in both, and their calls in the group of the month.
- **People who left** are listed as "Former member", without a name or address.
- **To report by department, set up [groups](#groups-of-people).** Without them,
  and with user names on, give the AI client your org chart: it groups the
  people `usage_by_person` returns.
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
user names on. The group of a person is stored in AnythingMCP with the month it
starts from, [as long as a report can need it](#groups-of-people), and
administrators see it in **Settings → Users** also while user names are off. The reports are computed from the call log when someone asks for
them; AnythingMCP stores no copy of them. An AI client that reads a report
processes it under its own terms.

The audit log records that a usage tool was called, by whom and when, also for a
test run on the connector page. It does not store the arguments or the answer,
because more people can open the log than can use these tools.

## API

Administrators only:

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/usage-analytics/settings` | The two switches and the choice: `{ "enabled": true, "names": false, "split": "role", "splits": [] }`. `splits` lists every choice with its first month, such as `{ "from": "2027-01", "split": "group" }`; before the first one it is `role`. `split` is `null` when the stored choices are damaged. |
| PUT | `/api/usage-analytics/settings` | Set both. `names` is stored as `false` while `enabled` is `false`. `split` (`role`, `group`) counts from the current calendar month on and stays as it is when left out. |
| GET | `/api/usage-analytics/report` | The report page. `from`, `to`, `view` (`person`, `connector`, `group`, `detail`), `people`, `connectors` and `groups` (ids, comma-separated, at most 100; `groups=none` for people without one), `limit` (at most 200), `offset`. Without user names, `view=person` and `view=group` take complete calendar months only, `view=group` only months from which on the workspace reports by group, and `people` and `groups` are refused. 409 while usage reports are off. |
| GET | `/api/usage-analytics/report/options` | The connectors, people and groups to filter by |
| GET | `/api/usage-analytics/report/export` | All rows as CSV. The filters above and `separator` (`comma`, `semicolon`) |
| GET | `/api/usage-analytics/groups` | The groups, and the group of each member who is in one. Also while usage reports are off. The calls below answer 409 when another change is being saved at the same moment. |
| POST | `/api/usage-analytics/groups` | Create one: `{ "name": "Sales" }`. 409 while usage reports are off. |
| PATCH, DELETE | `/api/usage-analytics/groups/{id}` | Rename or delete it |
| PUT | `/api/usage-analytics/groups/members` | `{ "userIds": ["…"], "groupId": "…", "earlierMonths": false }`; `groupId: null` for no group, at most 500 people. `earlierMonths: true` answers 409 while user names are off. While usage reports are off, only people who are in a group can be moved or taken out. |
| POST | `/api/usage-analytics/groups/import` | `{ "csv": "email,group\n…", "apply": false, "earlierMonths": false }`. Without `apply: true` it only says what it would change, and which first line it skips (`header`). 409 while usage reports are off. |
| GET | `/api/usage-analytics/connector` | The connector of the workspace, or `null`. `needsOwner` is true when its owner is no administrator any more. |
| POST | `/api/usage-analytics/connector` | Add it, or take it over when `needsOwner` is true. 409 while usage reports are off. |
| PUT | `/api/connectors/{id}` | `isActive: true` for this connector answers 409 while usage reports are off. |
