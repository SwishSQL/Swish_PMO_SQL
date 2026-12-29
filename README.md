# SWiSH PMO (SQL Server edition)

This is the SQL Server edition of SWiSH PMO: the same application as the PostgreSQL edition (same screens, rules and API), with
the data layer on Microsoft SQL Server 2019 or newer, for the company server. **IT: start with `docs/DEPLOY-IT.md`.** How each
PostgreSQL construct was written in T-SQL is in `docs/TSQL-CONVERSION-GUIDE.md`.

Portfolio and project management for the Project Management Office: the quarter's
projects on one route map, a full plan per project (Gantt with dependencies,
critical path and baseline), the weekly status cycle with a meeting mode, and an
executive report that prints to PDF. English and Arabic, light and dark.

This is **Phase 1**. Phase 2 (3-year roadmap and automated project selection by
criteria) and Phase 3 (enforced lifecycle gates: charter, scope, schedule, cost,
closure, post-closure) build on the same data model. Every project already
carries a lifecycle `stage`.

## Run locally

You need Node 22 and a SQL Server (an empty database and a login that owns it, see `docs/DEPLOY-IT.md`).

```bash
npm install
cp .env.example .env   # fill in the MSSQL_* settings and OWNER_EMAIL
npm run dev:server     # API on :8090
npm run dev            # UI on :5180
```

The server creates the tables on its first start (`sql/schema.sql`). With `OWNER_EMAIL=you@swishhh.net` in `.env` (git-ignored)
it prints the owner's setup link (`/#/activate/...`): open it on the UI's address to choose your password.

## Tests

```bash
TEST_MSSQL_USER=<login that may create databases> TEST_MSSQL_PASSWORD=<password> npm test
```

Unit tests for the working calendar, the scheduling engine and the tracker flags, and an end-to-end run of the real server on a
new, empty SQL Server database made for the run and dropped afterwards (no company data, no `.env`; at compatibility level 150,
so nothing newer than SQL Server 2019 can slip in): accounts, permissions, deadline changes and their approval, notifications,
escalations, holidays and the Excel export. `TEST_MSSQL_HOST` and `TEST_MSSQL_PORT` default to localhost and 1433.

## Import the tracker

The real projects come from the Execution Framework tracker. Export it
(`Export to Excel` on the tracker's dashboard), put the file under
`data/source/` (git-ignored: it is company data), and run:

```bash
npm run import -- data/source/execution-framework-all-2026-10-13.xlsx
```

Against the company database, run it where the `.env` points at it.

- Reads the `Projects` and `Milestones` sheets. Never writes to the tracker.
- Tracker categories become departments, phases become summary rows, each
  milestone becomes a milestone with its original deadline kept as the
  baseline, so slips show on the route map and the Gantt.
- Project % complete follows the tracker's rule: completed milestones over
  non-cancelled milestones.
- Blockers on open milestones become open issues. People are kept by name and
  linked to accounts automatically once the owner adds a user with that name.
- One transaction, then a check against counts taken from the spreadsheet; any
  mismatch fails the run. Add `--update` to replace projects that already
  exist (their app-side edits are lost). Details land in `data/import-report.json`.
## Accounts and permissions

The same model as the other SWiSH systems. No password lives in code or in an
environment variable.

- Only `@swishhh.net` emails can have accounts.
- Nobody can sign up. `OWNER_EMAIL` lists the protected owners (one address, or several separated by commas): always active,
  always PMO admin. The owner and the system admins the owner appoints are the
  only accounts that can create accounts, reset passwords and edit roles and
  permissions. No role can be given that power, not even PMO admin.
- The owner adds people from **Users & permissions** with an email, a company role and their system roles
  (see "Company role and system roles" below), never a password. Saving shows a **one-time setup link** (valid 7 days) to
  send them on Teams or WhatsApp; opening it, they choose a password and type
  it twice. Knowing someone's email is not enough to claim an account: the
  sign-in form refuses accounts that are not set up. Only a SHA-256 of the
  link's token is stored. A lost or expired link: **New setup link** on the
  person's card (the old link stops working).
- **Reset password** clears it, signs the person out and gives a new setup link.
- Passwords are at least 10 characters (`MIN_PASSWORD` in `shared/permissions.ts`,
  the old tracker's rule). The sign-in form answers "Email or password is not
  correct" for an unknown email and a wrong password alike, takes the same time
  for both, and locks after 8 failures per account or 30 per address for 15 minutes.
- The owner has nobody above them to send a link: while the owner account is
  not set up, each boot prints a fresh setup link to the server log. Set
  `APP_URL` for a full address. If every admin is locked out, `npm run invite-link -- someone@swishhh.net`
  (run on the server, where `.env` points at the database) resets that account and
  prints a link.
- Inside a project the chain is: **company owner -> department head -> project manager
  -> employee** (see "Roles and hierarchy" below). The project manager (or the head
  of its department, or the PMO) plans: adds, removes, orders and links tasks, gives
  them out, and decides about the project itself (manager, team, stage, budget,
  quarter, department, priority, dates). Everyone else reports on the tasks given to
  them and sees only those. **Re-baseline** (replacing every original date) is the
  PMO's alone and needs a reason, kept in the activity log.
- Roles are editable rows with switches for ten permissions (see
  `shared/permissions.ts`). Changes apply on the next request. The PMO admin
  role is locked to every permission.

## Milestone updates

Each task or milestone keeps an update log (`milestone_updates`), the way the
old tracker did. The task panel has one **Post an update** form (status, %,
what happened, blocker); the server writes one history row per report, with
author and time, and `tasks.update_comment` stays the latest word for the
portfolio and the report. Renames and date moves are plan changes, not
reports, and leave no row. On boot, every imported tracker comment becomes
the first row of its history (once, with no author). Deleting a task removes
its history; `--update` re-imports do too.

## Deadline changes and escalations

**Moving a milestone's deadline needs a reason** (a dialog asks, on the Gantt drag and on the date field).
The move applies at once so the plan stays live, and is kept in `deadline_changes` with who, when, from,
to and why. A move by the project manager or the PMO is approved when made; a team member's waits
(*Waiting for approval*) until the manager or the PMO approves it, or rejects it and the date goes back
(refused if it has moved again since). A person never decides on their own request. The **original
deadline** (`baseline_end`) is written the first time a milestone moves and never again; only the PMO's
re-baseline replaces it. A milestone pushed along by its predecessor gets an automatic, approved row.
Plain tasks and phases move without a reason: only milestones are commitments.

**Escalations** (`escalations`) are raised from the task panel: to whom, a note, and a level that is one
above the highest still open (1, 2, 3...). They are closed when resolved. Anyone who can edit the project
raises and closes them; whoever can see the project reads them.

The Dashboard counts **late or missing escalations** with the tracker's rule: a milestone past its deadline
that nobody escalated, or first escalated after the deadline (before or on the day is fine). The old
tracker's export carries no escalation history, so at the import every overdue milestone counts as never
escalated; the figure falls as escalations are logged. A second tile counts the **date changes waiting for
approval**. Both open the Milestones page on that filter.

## Notifications

The bell at the foot of the sidebar shows how many are unread; the list opens beside the page, and a
click marks one read and goes to the milestone (or to My work / Weekly review for reminders). Stored in
`notifications`, one row per person; nobody reads or marks another person's, and nobody is told about
their own action.

| What happens | Who is told |
| --- | --- |
| A team member moves a milestone's deadline | the project manager, or every PMO account if the project has none |
| That request is approved or rejected | the person who asked |
| An escalation is raised | the person it goes to (when the name matches an account) and the project manager |
| A milestone gets a new owner | the new owner |
| Someone is added to a project team | that person |
| Daily, on first opening the system | the owner of overdue, due-within-2-days or stale milestones: one summary a day |
| Weekly | a project manager whose weekly update is not filed yet: once a week |

The reminders are made when the bell asks for the count (every minute while the system is open), so no
scheduled job is needed; a unique key per person and day (or week) keeps them to one. Work given to someone is also emailed (see below); there is no
email yet: that waits on IT for a Microsoft 365 sender.

## Phones, tablets and other devices

The same page adapts from a 360px phone to a wide desktop screen, in English and Arabic (right to left).

- **Phone (up to 860px)**: the sidebar becomes a slim header with the logo, search, the bell and a menu
  button; the menu opens as a full sheet with every page, language, theme, sign out and the account. It
  closes on choosing a page or on Esc, and the page behind it does not scroll.
- **Touch screens**: buttons, tabs, chips and links get 40px hit areas, and fields use 16px text so an
  iPhone does not zoom in when one is tapped. Panels open full width. On the plan, a swipe scrolls the
  Gantt and a tap opens the milestone (its panel has the date fields); dragging bars is for mouse and pen.
- **Notch and home bar**: the page runs edge to edge (`viewport-fit=cover`) and keeps clear of them.
- **Add to home screen** (iPhone and Android): web app manifest and icons in `client/public`, so it opens
  full screen like an app. It is the website, not a store app; a Capacitor build is the route to one.
- Older browsers: `100dvh` has a `100vh` fallback. Targets Safari 16+, Chrome and Edge 105+, Firefox 110+.

## Search

The box under the logo, or **Ctrl+K** (Cmd+K on a Mac) from any page. It finds projects (name, Arabic
name, code) and milestones (name, code, owner) among the projects you can see, and lists the pages to
jump to. Arrow keys move, Enter opens: a project opens its page, a milestone opens its plan with the
milestone's panel. Arabic letter forms are folded on both sides (أ إ آ -> ا, ة -> ه, ى -> ي), so a name is
found however it was typed. Two letters are the minimum; at most 6 projects and 10 milestones come
back. Endpoint: `GET /api/search?q=`, same visibility as the portfolio.

## Working calendar

Friday and Saturday are off; the official holidays are kept under **Users & permissions -> Calendar**
(owner and system admins), one entry per holiday, several days for Eid. Like MS Project's calendar:

- The plan's **Days** column counts working days.
- A task pushed along by its predecessor starts on the first working day after it (a lag counts
  working days) and keeps its length in working days, stretching over the days off.
- A date on a Friday, a Saturday or a holiday is flagged under the date in the task panel, and holidays
  are tinted in the Gantt (named on hover in the header).

Adding or removing a holiday does not move plans already scheduled. The tracker's discipline flags
(overdue, needs an update after 7 days, the 4-day warning) stay in calendar days, as the tracker counts
them; switching them to working days is the PMO's decision.

## Co-owners, departments and the activity log

- **Co-owners**: every name on a milestone's co-owners list that matches an account is linked
  (`task_coowners`, filled by the same name matching as owners). Those milestones show in the person's
  **My work** with a *Co-owner* badge, and the person joins the project team, as owners do (so they can
  update the plan, like any team member). Editing the co-owners list re-links that milestone at once.
- **Departments** (Users & permissions -> Departments, owner and system admins): English and Arabic
  names and the department head, editable; the code and colour never change, so nothing that points at
  a department moves. New departments take a code once.
- **Activity log** (Users & permissions -> Activity log, owner and system admins): every create, change
  and decision the system records, newest first, 50 a page, filtered by kind, person and date range
  (Kuwait days). Department changes and health/stage changes show before -> after.

## Speed

What made the system feel heavy, measured on a slow line (1.6 Mbps, 150 ms, CPU x4):
responses were not compressed (the 720 KB script travelled as 720 KB), every page
reloaded all its data on each visit, and everything shipped in one script. Now: responses are
gzip-compressed (`compression`), the plan editor and the admin pages load the first time they are
opened, pages already visited show at once from memory and refresh behind the scenes (`useLoad`
with a key; cleared on sign-out), the Gantt redraws only its month labels on horizontal scroll, and
the Milestones page starts with 60 rows. Cold load 6.7 s to 3.1 s, first Milestones visit
3.6 s to 1.6 s. The grain and gradient background layers were tested and are not a cost.

## Dashboard and automatic flags

The **Dashboard** (second item in the menu) is the health of the PMO, read from its projects with the same counts as the home page: where all
projects stand, how the ongoing ones perform, what moved in a chosen period (this quarter to begin with), the quarterly trends, the
portfolios compared, and the projects delayed or at risk. Those who see projects but not the plan get the same page over the projects.
Projects linked to no portfolio are not in the figures; the PMO sees how many there are. Milestones are followed on their own page.
The milestone flags come from the milestone itself, in one place (`shared/health.ts`), so the Milestones page and the Excel export agree:

- **Overdue**: open and past its deadline.
- **Needs update**: open and no report for more than 7 days (never reported counts).
- **Early warning**: not late yet, and blocked or with a blocker logged.
- **At risk (auto)**: not late yet, due within 4 days and not started.

The 7 and 4 are the old tracker's defaults; they are the PMO's to confirm and change
(`STALE_DAYS`, `WARNING_DAYS`). On the 13 Oct import it gives 157 needs-update, the same
figure as the tracker. Late or missing escalations need escalation records, which are not built yet.

## Executive report and Weekly Stand-up

The **Executive report** is written for the chief executive and the board: the big picture of a period (this quarter
unless changed), in two to three printed pages. It shows, in this order: the active projects and how many are on track,
at risk or delayed, and the projects closed in the period (figures and a bar chart by status); the departments that
carry projects and how many each has (a bar chart, coloured by status); **By department** (projects, active, closed,
average progress against what was expected by today, and the overall status, which is the most serious one among the
department's active projects); the **delayed projects** with their department, project manager and planned finish;
the **project managers**, each with the projects they are responsible for; and the projects closed in the period.
It has no milestone, task or weekly detail: that stays on the project pages, the Milestones page and the stand-up.
Department names are the ones kept in Users & permissions > Departments; a name corrected there is corrected here
and everywhere else. On paper it is A4, always light, without the screen's background.

The **Weekly Stand-up** table has the project's **start date** and **end date**, the end date with how long is left
("Ends in 3 weeks"), in amber within 14 days of the end and in red once it has passed. Every column can be made wider
or narrower by dragging the edge of its heading (or with the arrow keys on that edge); the layout is kept for each
person on their device (`client/lib/columnWidths.ts`) and "Reset column widths" brings the table's own layout back.
The meeting mode shows the start and the finish of the project on screen as well.

## Excel export

Export to Excel on the Portfolio (the quarter on screen, or **All projects**), on the
Milestones page (exactly the filtered rows) and on each project (its row, milestones,
the whole plan, update log, risks and weekly updates). Each person exports only what
they can see on screen. The Projects and Milestones sheets use the old tracker's column
names and words, so pivots built on the tracker keep working. `% Complete` follows the
tracker rule; the app's duration-weighted figure is in `Plan % Complete`. Times are
Kuwait time.

It is a report, not a backup. An exported workbook imports back through
`npm run import` for projects shaped like the tracker's (milestones only: tasks, risks,
weekly updates and the update log are not rebuilt, and `--update` replaces the project).
Use the Backup tab for a full copy.

## Backups

Two layers:

1. **SQL Server backups** of the `swish_pmo` database, as IT does for the company's other databases.
2. **The in-app file**: **Users & permissions -> Backup** (owner and system admins) downloads the whole database as one
   `.sql` file to keep outside the server. The page warns when the last download is over 7 days old. Passwords, sessions and
   setup links are left out. To restore, start the app once on the target database (so the tables exist), then:
   `sqlcmd -S <server> -d <database> -U <login> -b -i swish-pmo-backup-<date>.sql`.
   It replaces every row in one transaction. Every account then needs a new setup link (the owner's is in the start-up log).

   A file downloaded from a version that failed with *Cannot insert the value NULL into column 'tours_seen'* holds all its
   data: in it, add `AS JSON` after `[tours_seen] NVARCHAR(MAX) '$."tours_seen"'` and after
   `[request] NVARCHAR(MAX) '$."request"'`, then run it again.

## Profile photos

Under **My account** (the name at the bottom of the sidebar) each person adds, places or removes their own photo. The page
cuts it square and makes it small before sending it, so the original file's details (where and when it was taken) are not
kept. The photo then shows wherever their initials did. It is kept in the database (`user_photos`), so backups hold it.

## Deploy (company server)

See `docs/DEPLOY-IT.md`: the database and login, `npm ci`, `npm run build`, the `.env` settings, `npm start`, and how to move the
data of the PostgreSQL edition across once (`npm run migrate:from-postgres`).

- `/api/health` answers 200 only when the database answers.
- Every response carries a Content-Security-Policy (own scripts only, no inline
  scripts: the pre-paint theme script lives in `client/public/boot.js`), nosniff,
  no framing, same-origin referrer and HSTS.

## Layout

| Path | What lives there |
| --- | --- |
| `shared/schedule.ts` | Roll-ups, weighted progress, critical path, successor push. Used by server and browser. |
| `shared/dates.ts` | Calendar-day maths on `YYYY-MM-DD` strings. The work week starts Sunday (Kuwait). |
| `server/routes/` | `auth`, `meta` (people, my work), `projects` (plan, updates, risks). |
| `client/components/RouteMap.tsx` | The portfolio route map. |
| `client/components/Gantt.tsx` | The plan editor. |
| `client/pages/` | Portfolio, project, weekly review and meeting, report, my work, people. |

## Company role and system roles

A person's place in the company and what they do in the system are two separate fields, so one never hides the other:

- **Company role**: one per person, or none (CEO, Board Member, General Manager, Chairman, Department head, Team member ...). A select in the
  person's form. Stored in `users.company_role_id`.
- **System / project roles**: as many as apply, as checkboxes (PMO admin, Project manager, Program manager ...).
  Stored in `user_roles`.

A person who is a department head and a project manager holds both, appears under both in every list and filter (the Users page
has one line of filters for each kind, and the two can be combined), and may do what **all** their roles allow together (the view
`dbo.user_perms`). Everyone needs at least one role of either kind; an account added with no role chosen starts as Team member
(its company role).
The owner and the system admins always hold PMO admin. Nobody changes their own roles, the owner apart: nobody else may change
the owner's account, so the owner sets their own company role and further roles (PMO admin stays).

Each role is of one kind, chosen under **Roles & permissions** (*Type of role*) and shown there in two groups. Changing a role's
kind moves the people on it to the other field; a system role cannot become a company role while someone on it already has
another company role. A role is deleted only when nobody holds it.

**On existing data**: the first boot after this change sorts the existing roles once (`roles-split-1` in `server/seed.ts`).
Company owner, Department head and Executive, and any role named CEO, Board Member, Chairman, General Manager or the like, become
company roles; the rest stay system roles. "Company General Manager" is renamed **General Manager**. Each person keeps the
one role they had, in the field of its kind, so nobody gains or loses a permission. Tick the further roles a person holds
afterwards. `users.role_id` is kept as the person's first role for anything that still reads one role; the API still accepts a
single `roleId`, which means that role and no other.

On the Users page, **Project manager** in the line of system roles also lists whoever runs a project today, ticked or not
(`listedUnder` in `shared/permissions.ts`), so Department head and Project manager together finds the heads who run projects.
It is a listing only: what a person may do is still their roles alone. When the two lines match nobody, the page says so.

**Team member is a company role** (2026-12). It was a system role before. The first start after this change moves it
once (`member-company-1` in `server/seed.ts`): whoever held it and had no company role gets it as their company role, and keeps
their other system roles; whoever already had a company role keeps that one and no longer holds Team member (the log names
them). What the role allows does not change. After that its kind is the PMO's to change, like any role.

**Going back to the version before this change** keeps accounts and teams readable: it reads `users.role_id` as the person's
one role, and deleting an account still works. An account it adds, or a role it gives a person, is taken up at the next
start of this version as that person's only role (the exception: someone with several system roles and neither a company
role nor PMO admin, moved to another of those same roles, keeps them all). It does not know the project roles Team member
and FYI: started with its own `sql/schema.sql` it turns them into its plain Member, and they stay that; started with this
version's file (only the build rolled back) it keeps them, lets those people see and work in the project, and its Team tab
does not save until they are given one of its own roles.

## Default roles

Created on first boot and editable afterwards (except PMO admin).

| Role | Kind | Starts with |
| --- | --- | --- |
| PMO admin | System | Every permission. Locked. The only role that approves closing a project. |
| Company owner | Company | See every project, report and meetings (read only), and start a project in any department. |
| Department head | Company | Start projects in the departments they head, edit their projects, file weekly updates, see the report. |
| Executive | Company | See every project, run the review meeting, see the report. |
| Project manager | System | Their own projects only: edit them, file weekly updates, see the report, and start a plan project nobody has started yet. |
| Program manager | System | The same as Project manager to begin with; a role of its own so the two can be told apart and given different permissions. |
| Team member | Company | Edit the projects they belong to (their own tasks, unless they manage the project). |

## Roles and hierarchy

Who does what is decided by a person's roles (what they can do anywhere) together with their place in each project
(project manager, team member) and in each department (head). So the same employee is the manager of one project and an
ordinary team member in another. The system says **Project manager** everywhere; "project owner" is no longer used
(the Excel export column is *Project Manager*, and the import reads either name).

| Level | How they are set | What they do |
| --- | --- | --- |
| **Company owner** | The role *Company owner* | Sees everything. Cannot change anything. Starts a project in any department. Unless they name someone else the department's head manages it, because a project manager has to be able to edit the project. |
| **Department head** | The role *Department head*, plus the account chosen under Users & permissions -> Departments | Only a department head starts projects, and only in the departments they head. Sees every project of the department and runs it like its manager. Picks the project manager (any employee; themselves if they do not name one). |
| **Project manager** | The person named as the project's manager (any employee) | Plans (tasks, order, links), gives tasks out, edits the project, files the weekly update, asks to close it. |
| **Employee** | A member of the project, and a task given to them | Sees and updates only the tasks given to them (progress, status, blocker, comment; a milestone date change waits for approval as before). Cannot add, remove, link or give out tasks. |

Visibility follows the same lines: an employee's Milestones page, search, route map, My work and the project's plan
show only their own tasks (with the phases above them). The project manager, the department head, the PMO and the people
who see everything see whole plans.

**Creating a project** (the form and the assistant ask the same things):

- **Project manager**: the person who creates it, unless they choose someone else (a plan project already given to a
  project manager defaults to that person). The **project department** is that manager's, filled in from their account; a
  list appears only when the account has none, or for a head of several departments. Someone who may start a project but
  edit none (the *Company owner* role on its own) chooses the manager.
- **Beneficiary departments** (at least one, or *All departments*): the departments that will receive the outcome. Their
  people, and their heads, see the project and its progress and change nothing; budget, resources, business case and risk
  plan stay with those who run it.
- **Sponsor**: the manager who authorized the project.
- **Key stakeholders**: each person is a **Task assignee** (joins the team, sees the project once a task is theirs) or
  **FYI** (sees it at once, changes nothing). Nobody is sent a notice that would open onto "no such project".
- **Risk Register** (at least one): description, level (low, medium, high) and the action required. They land in the
  project's *Risks & issues*. The *Risk management strategy* is the PMO's: it is no longer asked of a new project, and
  what earlier projects state stays and is edited in the details.
- **Milestones** are not part of creation: they are added in the **Plan** tab afterwards.
- The **Name in Arabic** is no longer asked at creation; the field stays in the project details.

The head of the department is still told when someone else starts a project there.

**A person's role in a project** is set by the project manager in the **Team** tab, for that project only and whatever the
person's company role is. It is chosen when the person is added and can be changed later:

| Role in the project | What it means |
| --- | --- |
| **Team member** | Takes part in the project: sees it and works on what is given to them. The default. |
| **Task assignee** | Is given particular tasks: sees the project once a task is theirs. A person given a task who is not on the team joins as this at once. |
| **FYI** | Kept informed: sees the project's information and changes nothing in it. |

Roles given before this change (Team lead, Subject matter expert, Stakeholder / Reviewer, PMO coordinator) stay where they
are set and are no longer offered; the earlier "Member" is shown as Task assignee and behaves the same (the database
still writes it `Member`, so an older version of the application reads every team as it did).

**On existing data**: on the first boot after this change the old *Project manager* role loses "create projects"
(once; later edits to roles are left alone), and a department head typed in the old tracker is linked to the
account of the same name when exactly one account has it. Check the Departments tab and link the rest.

## First sign-in by email

The PMO creates the person (company email and role) and that is all. The person opens the sign-in page, types
their company email and chooses **First time here? Email me my password**: a temporary password is emailed to that
mailbox, which only its owner can read. They sign in with it and are made to **choose their own password** before
anything else opens (the server refuses every other request until they have). No link has to be sent by hand.

- The temporary password is random (12 characters in three groups), works for **24 hours** and only until they
  choose their own; the emailed one stops working at once. A new one can be asked for every **10 minutes**, 20 asks
  per hour per address. A request for an email that has no account waiting, or one that already has its own
  password, gets the **same answer** and sends nothing: nobody can learn who has an account, and nobody can lock
  a colleague out by asking.
- If the mail cannot be sent, the account is put back as it was and the person is told to try again or ask the
  PMO, whose setup link still works. The link stays as the **backup** for the owner and the admins (the owner's
  own first sign-in is by the link printed in the boot log); an admin can replace an emailed password with a link.
- **Reset password** (owner and admins) clears the password; the person asks for a new one the same way.
- **Test email** (Users & permissions, owner and admins; shown when mail is set up) sends a test message to the admin's own
  address and shows what the mail server answered. `535 5.7.3 Authentication unsuccessful` is a wrong user name or
  password (an updated mailbox password not yet changed in `SMTP_PASS`); `5.7.139` means Microsoft has switched off
  SMTP AUTH for that mailbox or tenant (IT enables *Authenticated SMTP* for the mailbox). The same text is in the
  server log as `[mail] could not send ...`.
- **Delete a person** (the bin icon on their card, owner and admins): removes the account for good after a dialog
  that says what it touches. Never the owner, never yourself, and a system admin only by the owner. Someone who
  **owns a project or heads a department cannot be deleted** until those have someone else (the dialog lists them);
  deactivating keeps everything and is the way to let someone go for now. Their sessions, notifications and team
  places go with them, their open tasks become unassigned (the name written on the task stays), and what they did
  stays in the history without their name. The deletion is in the activity log.
- It needs a mailbox: `SMTP_HOST`, `SMTP_PORT` (587, STARTTLS), `SMTP_USER`, `SMTP_PASS` and optionally
  `MAIL_FROM` in the server's `.env` (never committed). Without them the button is not shown and everything
  works as before. `MAIL_CC` is deliberately **not** read for these emails. Tests use a stand-in mail server.
- **Emails leave one at a time.** Microsoft 365 refuses a mailbox that opens several connections at once
  (`432 4.3.2 Concurrent connections limit exceeded`), and a round of reminders is many emails in the same moment,
  so each one waits for the one before it. An email the mail server answers "not now" to (the 400s) is tried again
  after 5 seconds and once more after 20 (`MAIL_RETRY_MS` changes the first pause); the log says
  `[mail] the mail server said "not now" ...`. A password, a setup link and the test email go ahead of the rest.

## SWiSH World single sign-on

SWiSH World (world.swishhh.net, the company's task hub) opens SWiSH PMO without the sign-in form. Its Apps tile and
its task links send the browser to `GET /api/sso/handoff?token=<JWT>` with a 60-second token (HS256, issuer
`swish-task-hub`, audience `PMO`) that carries the person's e-mail. `server/routes/sso.ts` verifies it with the shared
secret (`server/sso.ts`: plain `node:crypto`, no JWT library, the algorithm pinned to HS256), finds the **active** account
with that e-mail, stamps `last_login_at`, creates the same `pmo_session` cookie as `POST /api/auth/login`
(`createSession()` in `server/auth.ts`) and answers a 302 to the page asked for (`/#/projects/12/plan?task=345`, or
`/` for the tile). The route is mounted above `requireAuth`, so it is public; nothing else in the app changes.

- `.env`: `TASK_HUB_SSO_SECRET` (the same 64-character value as `SSO_SECRET_PMO` in SWiSH World's `.env`; shorter
  than 32 characters counts as missing and the route answers 500 "TASK_HUB_SSO_SECRET is not configured on SWiSH PMO")
  and, optionally, `TASK_HUB_SOURCE_CODE` (the audience, default `PMO`). `APP_URL` gives the public host for the
  return-address check. `README-SSO.txt` has the exact lines; `redeploy-sso.bat` restarts the service and checks.
- The token's role is ignored: permissions always come from the account's role here. Accounts are never created: an
  e-mail without an account lands on the sign-in page (`/login?sso=no-user`), a switched-off account with `?sso=disabled`.
  An identity mapping from SWiSH World (Settings -> Identity mapping) is tried only when no e-mail matches and may
  only point at an account with the same e-mail that is not a PMO admin, a system admin or an owner
  (`?sso=mapping-refused`). Two active accounts with one e-mail cannot exist (the column is unique); `?sso=ambiguous`
  is kept for parity with the other apps. The sign-in page shows one line for each (`client/pages/Login.tsx`).
- An account that is active but has no password yet (`must_set_password = 1`) or is still on an emailed temporary
  password (`temp_password = 1`) **is signed in**: SWiSH World has already verified the mailbox. The temporary-password
  gate still applies afterwards (the person chooses a password before anything else opens).
- `returnUrl` is honoured only on this app's own host (`APP_URL`, `pmo.swishhh.net`, the forwarded host), never for
  `/api/*` or the sign-in page, and the `Location` is always a relative path, so a token can never send the browser
  elsewhere.
- A bad or expired token answers 401 in plain text (the clock tolerance is 5 s: the hub runs on the same server);
  60 failed handoffs per address in 15 minutes answer 429 (a good token never counts; the limit keys on the address IIS
  ARR forwards in `X-Forwarded-For`). The app never writes the token or the request URL to its log; IIS's own W3C log
  still records the query string unless the `cs-uri-query` field is switched off for the site. Tests: `test/sso.test.ts`
  (the token check, the host check, the landing path, the mapping rule).

## The project assistant

On the Portfolio page, a department head (or the company owner, or the PMO) can choose **Create with the assistant**
and describe a project in a chat: "a new project called X for Supply Chain, from 1 November to the end of January,
to cut sorting time by half". The assistant (Claude, through the Anthropic API) fills in a **draft** beside the
chat: name, project manager, beneficiary departments, priority, dates, what each stage states, key stakeholders and the Risk
Register. It aims at a **complete** project: it fills in only what it was told and **asks** for the rest, a few questions at a
time, listed under its reply, and a "Still needed" line above the draft checks the same list. It proposes dates or risks only
when asked to ("suggest", "you decide"), and says so in a yellow note. Follow-ups apply on top of the draft. Create stays
closed until nothing is needed. Every field is editable by hand, and the hand edits travel with the next message.

The assistant **writes in English only** (reply, project name, risks, notes), whatever the person types: Arabic input is understood and translated. It runs on the fastest model (`claude-haiku-5-5`) with thinking off, low effort and a small output ceiling, because filling a form needs little reasoning and the waiting is the model writing; the chat shows the seconds waited, and every answer logs `[ai] <ms> model= in= out=` in the server log so the wait can be judged by numbers. If a request carries a setting the model rejects, the server asks again with the plain request. For more polish on unusual descriptions, `AI_MODEL=claude-sonnet-5-5` (or `claude-opus-5-5`) in `.env`, at the cost of speed.

**It only drafts.** Nothing exists until the person presses *Create the project*, which goes through the same creation
as the manual form, with the same rules: only a department head starts a project in their own department, the project
manager is chosen as described above, and so on. The chat endpoint (`POST /api/ai/project-draft`) offers the model the departments
and the people by name (no emails), forces a fixed JSON answer (structured output), and cleans whatever comes back before the
page sees it: unknown departments and people are dropped, dates are checked, and a risk level that is not one of the three is
read as medium. Twenty requests per person in any ten minutes; a refused or cut-off answer shows a plain message and the form
stays available.

**Switching it on**: set `ANTHROPIC_API_KEY` in `.env`. Without it the button is not shown and nothing else changes.
`AI_MODEL` overrides the model (default `claude-haiku-5-5`). **What leaves the system**: only what the person types in
the chat, the names of the departments, the active people's names, today's date and the current draft.
No projects, tasks or accounts are sent. Tests use a local stand-in for the API (no key, no network).

## Closing a project

Nobody marks a project finished alone. The project manager (or the department head, or the PMO) opens the project
and chooses **Request closure** with a note on what was delivered. The request waits, shown on the project and,
to people who approve, on top of the Dashboard. A **PMO admin** (anyone whose role holds *Approve project
closure*, which only PMO admin has by default) approves or rejects, with an optional reason:

- **Approve**: the project becomes stage *Closed*, health *Done*. The owner is told.
- **Reject**: the project carries on, and the owner sees the reason on the project and can ask again.

The stage *Closed* and the health *Done* cannot be set any other way (project details, weekly update) except by
someone who can approve, who may close directly. Nobody decides on their own request. Every step is in the
activity log (*closure.requested / approved / rejected*) and notifies the other side. A project nobody asked to
close stays open however complete its milestones are.

**The Delivery Document.** A request to close a project must carry it: a link to the document (SharePoint, OneDrive...) or the file itself
(PDF, Word, Excel, PowerPoint, image, text or zip, up to 8 MB, kept in the database and always served as a download), or both. Without one the request is
refused. The approver sees the link and the file on the Dashboard queue and on the project, and they stay on the project after it is closed.
A PMO admin who closes a project directly (no request) is not asked for one.

## Weekly update draft

In the **Write update** dialog, the project manager (or the head, or the PMO) can press **Draft from this week**. The
server collects what was reported on the project's milestones and tasks in the last 7 days (status, %, comment,
blocker), what is overdue or blocked, and what is due in the next 14 days, and the assistant writes the first draft of
the update: accomplishments, next steps, blockers and a suggested health. It only fills the boxes: the manager reads,
edits and saves, and nothing is filed until then. The draft is in English. Same switch as the project assistant
(`ANTHROPIC_API_KEY`; without it the button is not shown).

**What leaves the system** for one draft: the project's name, the names, dates, statuses, comments and blockers of its
tasks. No people, no emails and no other project. Same allowance as the assistant (20 requests per person per 10 minutes).
`POST /api/ai/weekly-draft/:id`, allowed to whoever may file the update.

## Ask about the projects

On the Portfolio page, **Ask about the projects** opens a chat for questions like "which Customer Care projects are late,
and why?" or "what is blocked this week?". The server builds a snapshot of **the projects this person can see**
(and, inside them, the tasks they can see: the same rules as the lists) and the assistant answers from it. It has no tools and
writes nothing: it can only read. It answers in the language of the question, mentions project codes, says when a reason is
not recorded instead of guessing one, and the codes under the answer open the projects. `POST /api/ai/ask`, any signed-in person.

**What leaves the system** for one question: for each visible project its name, code, department, owner's name, stage, health,
progress and dates, and its last weekly update (blockers, accomplishments, shortened); for the late or blocked tasks their names,
owners' names, blockers, latest comments and the reason of their last deadline move. At most 150 projects and 220 tasks.
Same allowance as the other assistants. The answer is only as good as what people recorded: check important figures in the project.

## Import a ready plan

**Create with the assistant** takes a pasted plan as well as a description: rows copied from an email, a Word or Excel table or
a list, in English or Arabic, up to 20000 characters. The project's name, dates, manager, deliverables and risks come from it;
its rows are not turned into milestones (they are added in the Plan tab, where a plan can also be imported). The result is the
same editable draft as before: nothing exists until the person presses Create.

## Nothing typed is lost

The New project form and the assistant **save themselves** to *My drafts* a moment after each change, once the project has a
name; the footer says when. While the server cannot be reached the work is kept on that device (7 days) and sent when it can
be, or offered back the next time the form opens. **Save as draft** saves at once. **My drafts**, at the top of the Portfolio,
lists them: *Continue* opens the form where it was left, *Delete* removes one. A draft from the assistant opens in the form,
without the chat.

A draft is not a project: it has no code, is in no list, figure or report, tells nobody (an @name in it included) and does not hold
the plan project it was started from. Only the person who wrote it sees it, up to 50 each. Who may create the project, and whether it
is complete, is checked when it is created; the draft goes with that same save, or when a request under the plan is sent for approval.
A project outside the plan waits for the PMO in its own draft (see *A new project is approved before it exists*).
Kept in `project_drafts`; API: `/api/project-drafts`, and `draftId` on `POST /api/projects`.

**Sessions.** A sign-in lasts 14 days from its last use and at most 30 days from signing in. When it ends while the app is
open, the page stays exactly as it is and asks for the sign-in over it. A failed read (the server restarting, the network
gone) signs nobody out. The server log says why a session ended, in lines starting `[session]` (expired, signed out,
password changed or reset, account switched off).

## Emails about work given to you

When mail is set up, three notifications are also sent by email, in English and Arabic, with a button that opens the
project (or the task): **you are made the manager of a project** (at creation, or when the manager is changed), **a task is
given to you**, and **a project is started in the department you head**. The email is sent after the request has answered and never holds
it up: if it cannot be sent, the in-app notification is still there and the failure is logged (`[mail] could not send ...`). Nobody is
emailed about their own action. Each person can switch these emails off in the notifications panel (**Also email me when work is given
to me**; stored in `users.email_notifications`, on by default). The first-sign-in email is separate and always sent when asked.

## The fixed phases

Every new project is built with the same ten phases, in this order (`shared/phases.ts`): **Definition, Data Collection,
Analysis, Design, Build, Validation, Pilot, Rollout, Approval, Closeout**. Whoever starts the project (the form or the assistant)
ticks the ones it needs, all ticked at first. The ticked phases share the project's window one after the other; the rest still
appear in the plan, struck through and marked **Not required**, with no bar. Switch one on or off later from the phase's panel
(the owner, the department head or the PMO): a phase that has work in it cannot be marked Not required, and work cannot be put
under a phase that is. A phase with nothing in it is not work: it weighs nothing in the project's progress and is not on the critical
path. Projects that already exist are left as they are.


## More emails

Besides work given to you, two things that wait for you are also emailed (same switch in the notifications panel): **a deadline change to decide**
(to the project manager, with the task and the reason) and **a project closure to approve** (to the approvers, with the delivery document). And once a week, on
**Sunday at 10:00 Kuwait time**, each project manager who still owes the weekly update for the week gets a reminder with the project codes (change the day with
`WEEKLY_REMINDER_DAY`, 0 = Sunday, and the hour with `WEEKLY_REMINDER_HOUR`; `NO_REMINDER_JOB=1` switches the job off). A row in `email_sent` per person and week keeps it to once, across restarts.
When the assistant is switched on, the reminder also carries an **AI briefing**: two or three sentences on the
manager's open projects and up to three actions for the week, from what is overdue, blocked or due in the next 14
days. Only project and task names, dates and statuses go to the model, never people or emails. If the model fails,
the plain reminder goes out instead. `AI_DIGEST=0` switches the briefing off. At the same time, the system users listed in `PMO_BRIEFING_TO`
(comma-separated emails) get the briefing on every active project, once a week.

**Daily follow-up agent.** Every working morning (Sunday to Thursday, from `FOLLOWUP_HOUR`, 9:00 Kuwait) it emails each
milestone owner (or the project manager when the owner has no account) about their milestones that are overdue, blocked,
due within 4 days and not started, or without an update for 7+ days and due within 14. The same milestone is asked about
again after `FOLLOWUP_EVERY_DAYS` (2). Replies go through the email assistant (propose, then change on agreement).
`FOLLOWUP_ENABLED=1` switches it on; `FOLLOWUP_TEST_TO=<email>` sends up to `FOLLOWUP_TEST_LIMIT` (3) of the day's
emails to that address only, marked with who they were for. A PMO admin can preview or run it: `POST /api/followups/run`.
When `ESCALATE_AFTER` (2) follow-ups on a milestone go unanswered (no update since), it escalates one level up the line:
the milestone's "escalate to" person, the project manager, the department head, then the PMO (`PMO_BRIEFING_TO`, else PMO
admins). Each escalation is recorded on the milestone (raised by the assistant) and the next level is emailed; the next
level needs another `ESCALATE_AFTER` unanswered follow-ups. Test mode records nothing and sends previews only.

**AI recommendations.** With the daily run, once a week per project (`RECOMMEND_EVERY_DAYS`, 7) and for active projects
with late, blocked or at-risk milestones, the model proposes up to 4 changes (a realistic new deadline, a milestone given
to someone with room, a higher priority, new project dates), each with its reason. The server keeps only what checks out
and emails the project manager (else the department head, else the PMO), at most `RECOMMEND_PER_DAY` (5) projects a day.
One reply approves all ("yes"), some ("1 and 3") or none ("no"); approved changes go through the API as that person.
In test mode one project a day goes to `FOLLOWUP_TEST_TO`, and approving it changes nothing. PMO: `POST /api/recommendations/run`.

**Replies by email.** With `INBOUND_ADDRESS` (the Postmark inbound address) and `INBOUND_SECRET` (16+ characters) set, every email
carries a Reply-To on that address with a tag signed for its recipient. Postmark posts replies to
`https://postmark:<INBOUND_SECRET>@<host>/api/inbound/postmark`; a reply whose tag matches its sender, from an active user, is
answered by email by the portfolio assistant, from the projects that person can see. Once per message, at most 30 a day per person.
A reply can also ask for a change: project dates, a task's progress/status/deadline/blocker/note, the weekly update, or a decision on
a pending deadline move, change request or closure. The server writes the proposal back in its own words; nothing changes until the
person replies YES to that email (within 24 hours, once). The change then goes through the app's own API as that person, so every
permission and rule applies and the activity log records it. Proposals are kept in `email_actions`.

## The shape of a plan

A plan has three levels: **phases** hold **milestones**, and a milestone holds the **tasks** that lead to it. A phase sits at
the top of the plan (or inside another phase); a milestone at the top or inside a phase; a task only inside a milestone. The
server refuses anything else (a task at the top, a task straight inside a phase, a milestone inside a milestone or a task, a
milestone with tasks turned into a task), and the plan's **Task** button adds the task inside the selected milestone (or next to
the selected task), while **Milestone** adds it inside the selected phase. A milestone keeps its own date and status; the tasks under it
count as work and widen what its phase spans. A new project puts each of its milestones inside a phase: the one it names (the
assistant picks one), else the one its date falls in. Plans that already exist are not rearranged.

## Change requests and the change log

The formal change process (Group Compliance, 21 Oct 2026). Any proposed change to a project's **scope, cost or schedule** is
written on a **change request** (the project's **Changes** tab, the fields of the Change Request template: requested by, date,
description, reasons, actions to implement it and their date), approved first by the **head of the project's department** and then by
the **PMO** (roles holding *Give the final approval of change requests*, `changes.approve`; PMO admin by default), and only then
applied. The request can carry the new values it proposes (start or end date, budget, scope, objective, a milestone's new date or its
cancellation, new milestones inside a phase); the PMO's approval makes **the system apply them**, and the new dates become the
approved baseline. Approvers can also reject (with the reason), put on hold and take off hold; the person who asked can withdraw it
while it waits. Nobody decides on their own request; a request asked by the head, or in a department with no head, goes straight to the PMO.
Each step is notified (and the ones waiting for a decision emailed) and kept in the activity log, and the Dashboard lists the
requests waiting for you.

**The lock.** Once a project has an **approved baseline**, its dates, budget, scope and objective, and its milestones (their
dates, adding, cancelling or removing one) change only through an approved change request: the server refuses a direct change
(409) and the screens disable those fields. The work inside a milestone (its tasks) still changes freely, unless moving it would
push a milestone. Before the baseline the plan changes freely, and change requests can still be recorded.

**The change log** is the list on the Changes tab and a **Change Log** sheet in the project's Excel export, with the columns of the
PMO's Change Log workbook (ID, date, requested by, description, reasons, status, progress / reason for rejection, actions / area of
impact, completion / launch date, notes, plus the approvals). The owner, head or PMO keep the follow-up columns up to date.

## Closing documents

**Who signs the closure off.** The people who must sign the closure of a project off are chosen from its **key
stakeholders only** (the accounts the project names as key stakeholders): one person or several. The form of a new
project asks for them on the Closure slide; afterwards the PMO changes them on the project page (Closure sign-off).
Whoever signs off stays a key stakeholder until someone else is named. Nobody named, no closing. A
request to close reaches each of them (in the app and by email) as well as the PMO; each signs it off or sends it
back with the reason (`POST /api/closure-requests/:id/signoff`), and the PMO approves only once all of them have
signed. Someone named sees the project. The names are kept with the project's extras and the decisions in the
activity log (see *Work plan, secret projects and the two targets* below): no table was added for them.

A request to close a project must carry two documents: the **Project Closure Report** and the signed **Project Sign-Off
Checklist** (PDF or Word, up to 8 MB each, kept in the database). Their templates download from the closure dialog
(`GET /api/templates/closure-report`, `/api/templates/sign-off-checklist`; the files are in `server/templates`). The Delivery
Document (link and/or file) is optional. The approver sees all of them in the Dashboard queue and on the project, and they stay on the
project after it is closed.

## The Portfolio by the transformation plan

The Portfolio no longer picks a quarter. It reads like the PMO's **SWiSH Transformation Capabilities** workbook (sheet
Projects): **Capability → Dimension → plan project → the projects of the system that deliver it → the project**. The top shows the
7 capabilities as cards (how many of their plan projects have started, the progress and health of their projects); a capability shows
its dimensions; a dimension lists its plan projects, each with the projects linked under it; a plan project shows the workbook's
columns (type, status, priority, owner, outcome, completion criteria, KPI, baseline, target, dates, parent initiative, dependency) and its
projects. A trail at the top leads back. The home page is titled **SWiSH Group PMO** (the sidebar still says Portfolio),
a capability **Portfolio: name** and a dimension **Program: name**. The figures and the route map / list below always cover the level on screen (the route map shows
two months back and four ahead).

The figures on top count **every project** of the level (`shared/planStatus.ts`): **Total** (the plan projects, and the projects added straight
to a program), **Activated** (a project manager is assigned and the project is created in the system), and of those **Closed** (every project
delivering it is closed) and **Ongoing**. The rest are **to start later**. Under them, how the ongoing ones perform: status, average progress
against expected, what starts and finishes in 90 days. A project counts from the day it is created: one with a start date to come has its own
status, is never late, and counts as 0% in both the progress and what is expected by today. Under every percentage is a line saying what it is
made of. The cards show the same figures per portfolio and program, the percentage being activated out of total. A figure opens the list of its projects.

**Quarterly trends** (`shared/quarters.ts`; the home page, each portfolio and each program, for those who oversee the plan, and the Dashboard)
shows the projects worked on, started and closed in each quarter, the planned starts of the next two, and how many were delayed or at risk
at its end (today's status; for past quarters the last weekly report, `GET /api/updates/health`), and compares any two quarters. A project
counts from its start date to the day its closure was approved; one closed before the system recorded that day takes its planned finish, and
the page says how many do.

- **The plan** lives in `capabilities`, `dimensions` and `initiatives`, seeded on first boot from `server/seeds/transformation-plan.json`
  (the V2 workbook: 7 capabilities, 58 dimensions, 172 plan projects). The PMO loads a new version of the workbook with **Update from
  the workbook**: new rows are added, existing ones (same capability, dimension and name) take the workbook's values, nothing is removed.
- **Links**: each project of the system belongs to one plan project (`projects.initiative_id`). The projects of the tracker are placed under
  their plan project **by the first boot** that finds them unlinked, from `server/seeds/plan-links.json` (by project code; `low` marks a guess).
  It runs once: the PMO changes any link, or removes it, from **Link projects to the plan** or a plan project's page, and those choices stay.
  Projects not in the list stay unlinked, are counted on top and can be shown, so none is lost.

## A new project is approved before it exists

Nothing shows in the system as a project until it has been approved. Who may start one is unchanged (the department head in
their department, the company owner, a project manager from the plan, the managers of a program on its page, the PMO); what
changes is that their project is first a **request**:

| Where the project sits | Who accepts it, in order |
| --- | --- |
| **Under the transformation plan** (it delivers a plan project, or is added to a program) | the **program manager**, then the **portfolio manager**, then the **PMO** |
| **Outside the plan** | the **PMO** |

- A step nobody holds is passed over, and so is one held by the person who asks, by someone who has already accepted an earlier
  step (one person manages the program and its portfolio), or by an account that is switched off. The rule is in
  `shared/approvals.ts` and is worked out from who manages the program and the portfolio **now**: change a manager and the
  request waits for the new one.
- **The PMO's own project** outside the plan is created at once. Under the plan it goes to the two managers and is created as soon
  as they have accepted, with no third step; with no manager to ask it is created at once.
- Whoever a request waits for **accepts** it or **rejects it with a reason**; a rejection ends it and the one who asked is told why.
  The one who asked follows each step (a notification) and can **withdraw** it while it waits.
- Each approver is told in the app and **by email**, finds it under **Needs your action**, and decides on the program's page (the
  managers) or on **Follow-up** (the PMO). The Portfolio's first page lists one's own requests and those waiting for one. Every
  row shows its way: the steps accepted, the one it waits at and for whom, and those still to come.
- A plan project nobody has started can be asked for once at a time, and stays free until its request is approved.

Nothing was added to the database for it. A request under the plan is a row of `project_requests` as before: the acceptances on
the way are kept with the form, in `body` (`approvals`), and `status` stays `pending` until the last decision. A request made
before these steps existed has no `approvals` and waits for the PMO, as it did. A project outside the plan waits in the
`project_drafts` row of the one who asked, under `request` (the form as it was sent, and where it stands): approved, the project
is created from it and the draft goes; rejected, the draft is theirs again with the reason, to change and send again. While it
waits it cannot be changed, only withdrawn. API: `POST /api/projects` answers **202** with `waitsAt` and `waitsFor` when it
made a request, **201** when it made the project; `GET /api/project-requests`; `POST /api/project-requests/:id/decide`;
`POST /api/project-requests/direct/:draftId/decide` (outside the plan, the PMO); `POST /api/project-drafts/:id/withdraw`.
Linking a project that already exists to a program is unchanged.

## Updating from the Milestones Tracker

**Update from the tracker** on the Portfolio (PMO only) takes the Milestones Tracker workbook (.xlsx, sheet `in`, header row "Project ID"), shows what it
would change (nothing is written), and applies it in one transaction:

- **Projects already in the system:** for the milestones that changed, the **status** (Completed = done, On Track = in progress, Not Started =
  to do, On Hold = blocked, Cancelled), **% complete**, the **last update comment** and the **blocker**; one row in the milestone's history
  each. Milestones are matched by their ID (`DF2-1` is `DF2-01`); an ID repeated in the file (the tracker repeats one per brand) counts
  only for the row whose description is the system milestone's own. Dates, owners, names and the plan are never touched.
- **Projects the system does not have:** created (department from the milestones' responsible department, phases and milestones as the
  tracker import makes them, baseline = the deadlines, linked to the plan from `plan-links.json` when listed).
- **Existing projects with no milestone at all** get the file's milestones.
- Milestones of the file that the system lacks for a project that has milestones, and milestones of the system the file lacks, are listed, not touched.

**Dates.** Opened in Arabic Excel, the tracker's month names become "?" ("29-?????-26"). The file's "Days to Deadline" survives: a deadline is the day
the file was calculated (found from the rows that still have a real date) plus those days. A deadline with neither is the next day with that number
(flagged in the preview). Only new projects and empty projects need dates.

## Work plan, secret projects and the two targets

**Work plan.** A new project states its work plan under Execution: tasks (name, duration in working days, start and
end dates, who does it) and milestones. At least one task is required. A milestone named *Start* is added by itself
on the project start date. The end date of a task follows its start and duration on the company calendar (Friday and
Saturday off, official holidays too). On creation a task goes into the phase its start date falls in, and whoever it
is given to joins the team as a task assignee. So a task now sits inside a milestone or straight inside a phase.

**Who a task of the work plan is given to.** The list names everyone. The people of the project's department, of a
department the creator heads themself, and those with no department are given the task at once; so is anyone, by the
PMO (`givesDirectly` in `shared/stageRequirements.ts`). Anyone else is of another department: the task is created
with nobody on it and their department head is asked (the PMO where it has no head), as when the project manager asks
in the plan afterwards (*Owner, Other departments*). The form says so under the task, each head hears once for the
project, and the task is theirs when the head approves. No table was added: it is the `owner_requests` already there.

**Secret projects.** A project marked secret (when it is created, or later in Details by whoever governs it) needs
no task: its *Start* and *End* milestones are enough. Whoever runs it, works on it or signs its closure off, the PMO
and those who see every project read all of it. Anyone else who can open it (the departments it is for, FYI) gets
its outline only: who runs it, its dates, its phases and its milestones. Tasks, risks, updates, documents, money and
the log stay out, on the page and in every list, export and answer.

**KPI targets.** Two levels. The *company target* is the minimum the project is measured against
(`projects.success_target`); once the project exists only the PMO changes it. The *project manager target* is their
own, higher one: optional, reaching it is an extra, missing it is not a failure once the company target is met.
*Minimum KPIs for project success* (`projects.success_metric`) is no longer asked of a new project: the two targets
say it. A project that states them keeps them, in Details and in its brief.

**The project team.** Every key stakeholder with an account is on the project team: picked in the form with their
roles, or added by the server when named in Details later (as a stakeholder), and there for as long as the project
names them. Others are added in the Team tab. Everyone is given one role or several: *Team Member*, *Subject Matter
Expert*, *Stakeholder* (for information), *Reviewer*, *Task Owner*. Everyone added sees the project in their own
account, with their roles in the Team tab, and hears when it is closed. What the roles let a person do is what
`project_members.role` holds, in the three values it always had: `Team member` (a team member, an expert or a
reviewer: works on the project), `Member` (only a task owner: works on the tasks given to them) and `FYI` (only
a stakeholder: reads, changes nothing). The roles themselves are kept with the project's extras, only for those
whose roles say more than that column.

**Where this is kept.** Nothing was added to the database's structure. The secret mark, the project manager target
and the people who sign the closure off are one row of `app_settings` per project (key `project:<id>`, the value
as JSON), written by `server/projectExtras.ts` and removed with the project. Each sign-off is a row of `activity`
(action `closure.signoff`). Tasks and milestones are rows of `tasks`, and a draft keeps its plan in its own JSON.

**Not there yet: the HR system.** Targets are text, and people are picked from the accounts and the staff directory
the system already has. Tying each KPI to the departments and people of an HR system needs that system's data (an
export or an API) and somewhere to keep the link: a change to the database, to be agreed first.
