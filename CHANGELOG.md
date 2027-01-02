# Changelog

All notable changes to the n8n-nodes-tallyfy project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Every release needs a heading here before it can be published.
`.github/workflows/release.yml` runs `scripts/check-changelog.sh` and fails the run when the
pushed tag has no matching heading, and `npm test` fails the same way as soon as `package.json`
is bumped without one.

## Release history note: 1.1.0 and 1.1.1

Both were published to npm by hand during the period when CI could not publish, and neither is
recorded below. They are left unrecorded on purpose: 1.1.2 supersedes both in behaviour, is npm
`latest`, and is the version the droplet installs, so reconstructing them buys nothing.

- **1.1.1**, npm 2026-07-26, **has no git tag at all**. It was published from an untagged tree at
  commit `ae00eae`, and covered `bfd4241..ae00eae` (the `v1.1.0` tag through the version bump).
  Its substance was one commit, `85f7d3a`: kick-off / prerun choice-field encoding on
  `process:launch` (#6), the forward-compatible `issue` process-status enum (#1), and the live-API
  jest layer.
- **1.1.0**, npm 2026-07-23, is tagged `v1.1.0` (`bfd4241`), but that tag's `Release` run failed
  and the version was hand-published the next day.

No `v1.1.1` tag will be created. Pushing a `v*` tag is this repo's publish trigger, so tagging a
historical commit would fire the release workflow against an old tree, and even a failed run signs
a permanent public provenance statement into the sigstore transparency log.

## Changelog discipline: where work in progress goes

**Between releases, entries go under `## [Unreleased]` below, never under the last released
version's heading.** Cutting a release means renaming that heading to `## [X.Y.Z] - YYYY-MM-DD`
and opening a fresh, empty `## [Unreleased]` above it. Nothing has to be hunted down and moved,
so nothing can be left behind.

This is what the preamble above has always claimed - Keep a Changelog prescribes `[Unreleased]` -
but the file did not actually have one until 2026-08-22, and `main` accumulated under the last
released heading instead. That put the `#30` fix under `## [1.1.3]`, a version tagged and
published a day before the fix landed (tallyfy/n8n#35). Both conventions were half-adopted at
once, which is the part that made it wrong rather than either convention on its own.

`## [Unreleased]` is invisible to the release gate by construction: `scripts/check-changelog.sh`
is only ever asked about a semantic version, from a `v*` tag or from `package.json`, and
"Unreleased" is never either. So it cannot accidentally satisfy a release that has not written
its own notes, and an empty `[Unreleased]` never blocks one. Both are covered by
`test/scripts/check-changelog.test.ts`.

## [Unreleased]

## [1.5.0] - 2027-01-02

### Before you update

Some workflows stop with an error after this update, and some get other items than before. Look for
yours in the two lists. Get Many on folders and on scheduled jobs works as before. If you come from 1.4.2
or older, read the entries of 1.4.3 as well. Task > Update Properties and Form Field > Update Value
changed there.

These stop with an error, so change them first:

- **Status Draft on processes or tasks**, and on the tasks of one guest or one member. They have no
  drafts. On processes the filter was ignored, so the workflow went on with every process. Choose
  another Status, or remove the filter if you want every item. (#63)
- **A Status from an expression that the list doesn't have**, on processes, tasks or tags. The error names
  the ones to choose from. The words of Tallyfy's API, such as `complete` and `overdue` for tasks or
  `special` and `activeProcesses` for tags, go on working. `archivedTemplates` on tags does not, and the
  node has no other filter for it.
- **`archived` together with another status**, such as `archived,complete` from an expression, on
  blueprints or tasks. The archived ones were left out without a word. Use a second node for them.
- **A Search of more than 500 characters, or a Search Term that long in the ID Finder.** Use a shorter text.
- **User ID 0 on Get User Tasks.** It gave your own tasks. Use Get My Tasks for them.

These go on, and they can get other items. Check the steps behind them:

- **Status on blueprints.** Active gave a few blueprints or none. Now it gives every one that isn't
  archived. Archived and Draft gave none, and now they give the archived ones and the ones that are not
  marked as completed.
- **Status on processes.** Completed gave every process, and now it gives the completed ones. Archived
  gave none, and now it gives the archived ones.
- **Status Archived on tasks** gave none, and now it gives the archived ones.
- **Tags.** Processes took IDs only, and blueprints and tasks took names only. Now each takes both. A list
  that came back empty for this reason has items now. A list of tasks also has the tasks that carry the
  tag themselves, such as a one-off task. Before, it had only the ones whose process carries it.
- **Search on groups and on the tasks of a guest** had no effect. Now the list has only what matches.
- **Process > Get Tasks** gives every task. It gave the first 10.
- **Sort By** works on more lists now, see below. So a list with a Limit can begin with other items.
- **A Limit from an expression that gives no number**, such as null, an empty text or a field that isn't
  there, counts as 50, the value that a new node starts with. Before, it counted as 20 or 10. On users and
  guests, a field that isn't there gave all of them, up to 9,999 users or 999 guests. Use Return All if you
  need more than 50.
- **`meta.pagination.links.next` is gone** from a list with a Limit, and `links` is empty. A workflow that
  read the address of the next page there gets only the first page. Use Return All. An item has the
  fields that it had.
- **Get User Tasks, Get My Tasks and the triggers in Polling mode** differ in some cases, see below. If
  you come from 1.4.1 or newer, the update itself starts no workflow. If you want a higher Limit for New
  Process Launched, Task Completed or Task Assigned To Me, set it after the first poll with the new
  version. Otherwise older items can start the workflow.
- **Task Completed and Task Assigned To Me in Polling mode, if you come from 1.4.0 or older.** The first
  poll can start the workflow for older tasks, up to the Limit, because those versions looked at other
  tasks. To avoid it, switch the workflow off before you update. After the update, rename the trigger and
  switch the workflow on again. A task that was finished or assigned while the workflow was off then starts
  nothing.

### Fixed
- **The Status filter works on blueprints, processes and tasks.** Some values, such as Completed on
  processes, went out under a name that the API doesn't know. The API ignored them, so the list
  came back whole or empty. A workflow that was saved with one of these values gives the right items
  after the update. Draft on processes and tasks is the exception, see above. Issue on blueprints and
  Archived on the tasks of one guest or one member still give an empty list. (#63)
- **Return All gives each item once.** The node went by page number, so an item could come twice or
  be left out when the list changed in the meantime. It now goes from page to page by a cursor. One
  thing can still be missed: an item that somebody edits in the meantime, in a list that is in the
  order of the last change, as blueprints are. Folders and scheduled jobs still go by page number.
  (#63, #75)
- **Sort By works on blueprints, tasks, guests, groups, tags and users too.** Only processes were
  sorted before. Tallyfy can't sort tasks, guests, tags and users by the date of their last change,
  so Updated Date leaves them in their usual order. On processes it had no effect either. There it now
  goes by the last activity, such as a finished task or a comment, because finishing a task doesn't
  change the `last_updated` of a process.
- **A Tallyfy Trigger in Polling mode starts for the first item after a poll that found nothing.** It
  took that item for a part of the backlog. This holds for a new process, a completed task, a task
  assigned to you and a comment.
- **New Process Launched and Task Completed no longer start for an old item that moves up in the
  list.** When a process was archived or a task was reopened, an older one took the last place in the
  list and started the workflow. A higher Limit did the same. This holds for items from before the
  trigger's first poll. One that was skipped later, because more new ones came between two polls than
  the Limit takes, can still start the workflow when it moves up.
- **Task Assigned To Me no longer starts for an old task that moves up in the list.** When you had more
  tasks to do than the Limit, completing one brought an older one into the list, and that one started
  the workflow. Now the trigger learns your open tasks at its first poll, the newest 5,000 of them. They
  do not start the workflow later, not even when you complete one and somebody reopens it. Until now that
  was so only for the tasks that fitted in the Limit. The trigger remembers 5,000 tasks, so it forgets the
  oldest ones when that many newer ones have come. An older task that is not open for you at the first
  poll starts the workflow when somebody assigns it to you, reopens it or restores it. (#75)
- **A Tallyfy Trigger in Polling mode no longer starts twice for an item that stays on the list for very
  long.** It remembers 5,000 items, and it forgot one that was still there when 5,000 newer ones had
  come. On a process or blueprint with more than 5,000 comments it started for old ones at every poll.
- **Comment Or Issue Added no longer starts for old comments when you point it at another process or
  blueprint.** The first poll after the change now learns which comments are there.

### Changed
- When the API refuses a list, the error says why.
- **Get User Tasks also gives a colleague's tasks in a process that only some members may open, when you
  are one of them.** Only administrators got those. It also gives a colleague's tasks in a process that was
  restricted before and is open to everyone now. In the same way, Get My Tasks and Task Assigned To Me
  leave out a step that a rule has hidden, when it is in a process that you may not open. (#75)
- Get User Tasks for an ID that no member has still stops with an error, and the error now names the ID.
  For a User ID that is no number, the error says what the field takes. (#75)
- Get Many, Get My Tasks, Get User Tasks, Get Guest Tasks, Get Tasks, List Steps, the ID Finder and the
  trigger in Polling mode wait 20 seconds when the API answers that there were too many requests, or
  fails to answer. Then they ask again, up to three times. The lists of folders and scheduled jobs, and
  Find Form Field ID, give an error, as before.
- **`total`, `total_pages` and `visible_tasks_total` can be null** in the `meta` of a list with a
  Limit, when there are very many items to count. The API stops counting after a moment, and the node
  does not pass on a guess.
- Find Task ID no longer has `visible_tasks_total` in its `meta` when it finds nothing.
- Items with a date in the same second can come in another order. In a list that goes from the last to
  the first, an item without a value, such as a task without a deadline, comes at the end and not at
  the start.
- Blueprint > List Steps and Process > Get Tasks give all of it as one page in `meta.pagination`.
- Filters that had no effect are no longer offered: Status for users, guests and groups, Tags for
  users, guests, groups, tags and the tasks of one guest or one member, Search for Get User Tasks, and
  all of them for folders.
- Task > Get Many, Get My Tasks and Find Task ID search in the names of tasks and of their processes,
  as before. When more than 4,000 processes have the text in their name, they also find tasks that have
  it in their description.

## [1.4.3] - 2027-01-02

### Fixed
- **Task > Update Properties keeps the people on a one-off task.** When all three Assign fields were
  empty, the node removed everyone from the task, so a workflow that only changed the title took its
  people away too. Now they stay. The people you do name still replace everyone on the task, and the
  help text of the three fields says so. If you left the fields empty to take everyone off a task, do
  that in Tallyfy from now on. If you leave them empty and set Max Assignable to a new limit that is
  lower than the number of people on the task, the step now stops with an error. Tasks that have lost
  their people stay as they are. (#77)
- **Form Field > Update Value no longer clears an Assignees answer when its three fields are empty.** The
  node sent an empty answer, and the people who were stored in the field were gone without an error. Now
  the step stops and says what to fill in. To clear the answer on purpose, turn on Clear The Answer, see
  below. (#80)
- **Form Field > Update Value clears an answer only when its new switch, Clear The Answer, is on.** An
  expression that gave nothing, or the Value (JSON) of a Multi-Select or a File that was left at `[]`, could
  clear the stored answer without an error. Now an empty value stops the step for every Field Type, and the
  error says what to fill in. **A workflow that clears an answer with an empty value has to turn the switch
  on.** It then clears the answer for every item. To clear it for some items only, give the switch an
  expression such as `{{ ($json.note) === null || String($json.note).trim() === '' }}`, with the whole
  expression of your own value in place of `$json.note`, both times. An item whose value is undefined,
  because the field is missing, is not cleared and stops the step. To clear a table, Value (JSON) still
  needs one entry for each of its columns. Option ID also takes a number from an expression now, which
  stopped the step before. (#83)

## [1.4.2] - 2026-11-19

### Changed
- The Tallyfy node, the trigger node and the credential now show the Tallyfy icon tile in place of the
  purple list tile (#66).

### Fixed
- **Template > List Steps returns every step.** It made one request with no page size, and the
  API sends 10 steps a page by default, so a template with more than 10 steps showed only its
  first 10 (a 12 step template came back as 10 on staging on 2026-10-24). It now asks for 100 a page and
  follows `meta.pagination.total_pages` to the last page, in the API's order. The output keeps its
  shape, one item with `data` and `meta`, so expressions such as `$json.data` still work; `data`
  holds every step and `meta` is the last page's. (tallyfy/work-queue#4260)

## [1.4.1] - 2026-10-24

### Fixed
- **Fetch Test Event polls in Polling mode.** It used to sit on "Listening for test event" and
  never call Tallyfy. The trigger declared its webhook for every node, whatever its Mode, and n8n
  starts a test run of any node with a webhook by waiting for a delivery. The webhook's method is
  now POST in Instant mode and empty in Polling, and n8n registers no webhook with an empty method,
  so in Polling a test run polls and returns the newest items. An active Polling trigger no longer
  registers an unused webhook either. Instant mode registers, subscribes and receives as before.
  Both node versions, and version 1's default of Polling, are unchanged. (#61, part of #3)
- **The canvas subtitle in Polling names the event in words**, such as "Polling: New Process
  Launched", where it showed the raw value "processLaunched". (#61)
- **Task Completed in Polling fires on completed tasks only.** It asked for `status=completed`,
  which the API does not know and ignores, so each poll returned unfinished tasks too. Their ids
  were marked seen, so when one of them was really completed later, the trigger never fired for
  it. It now asks for `status=complete`, the API's own name, and sorts newest completions first
  (`completed_newest`); without a sort the API pages by id, so most new completions were never on
  the page polled. Measured on Tallyfy staging: `completed` and a made-up value both returned all
  1,124 tasks, `complete` returned the 344 completed ones, and only the sorted first page held the
  latest completion. (#61)
- **Task Assigned To Me in Polling fires on the connected user's tasks only.** It sent
  `assignee=me` to the organization's task list, which has no such filter, so it fired for every
  new active task in the organization. It now reads the user's own list, `/me/tasks`, with
  `status=active`, newest first. (#61)

### Changed
- **In Instant mode a notice under Poll Times says it does nothing there.** n8n adds Poll Times
  to every polling trigger itself and reads it whenever it activates the workflow, Instant
  included, so hiding it in Instant mode would stop an Instant trigger from activating with
  "Could not get parameter". It stays, and the notice explains it. (#61)
- The README says that `template.id` in an Instant event is the template version's id, which the
  API answers with 404, and how to get the template id the API takes instead, until Tallyfy
  changes the payload (tallyfy/api-v2 #11317). (#61)

## [1.4.0] - 2026-10-23

### Changed
- **A newly added Tallyfy Trigger starts in Instant mode.** The trigger has a node version 2, and
  n8n gives a trigger you add the newest version. On version 2 Mode defaults to **Instant
  (Webhook)**; on version 1 it stays **Polling**. Every trigger saved before 1.4.0 stays on version
  1 and keeps the mode it had. That is why the default moved in a new version: n8n stores no mode
  for a trigger left on its default, so changing version 1's default would have switched every
  such trigger to Instant on upgrade. The organization webhook backend Instant needs (api-v2
  #9563) is on Tallyfy production. Instant needs a Tallyfy organization admin's credential and an
  n8n URL that Tallyfy can reach; without either, choose Polling. (#59, part of #3)
- The Mode descriptions and the README no longer say that backend is rolling out. (#59, part of
  #3)
- For contributors, nothing here ships in the package. The live suite's #9 tripwire now expects
  the 422 that staging answers, and still fails if the call succeeds or the old 500 comes back.
  The live suite reads staging credentials from `~/GitHub/tallyfy_staging_credentials.json`
  unless `TALLYFY_STAGING_CREDS` names another file, and no longer falls back to
  `~/Documents/GitHub`. (#59, part of #9)

### Fixed
- **A webhook subscription Tallyfy refuses for a reason other than admin rights now says why.**
  Every 403 used to read "Instant webhook triggers require a Tallyfy organization admin". Tallyfy
  also answers 403, with "The object you want to watch does not exist.", when the organization in
  the credential no longer resolves. That sentence now reaches you, with a pointer to the
  credential's Organization ID. The admin refusal, and a 403 with no readable body, still get the
  admin message. (#59, part of #3)
- **Form Field Update Value's help text says what Tallyfy does today.** For a run-level field that
  has never been filled, Tallyfy production answers 422 because no stored value matches the ID
  (api-v2 commit 77f046a70, 2026-09-17), where it used to answer 500. The text cited
  "api-v2 #9", which is this repository's issue number; it now cites tallyfy/api-v2 #5010.
  Setting such a field still does not work. (#59, part of #9)

## [1.3.0] - 2026-10-23

### Added
- **New Scheduled Job resource for Tallyfy's Once and Recurring jobs**, which api-v2 calls
  recurring jobs. Operations: Create, Get, Get Many, Get History, Update, Pause, Resume and
  Delete. (#53)
  - **Create** schedules a task or a process launch. A Once job runs one time, on the start date
    at the start time. A Recurring job repeats hourly, daily, weekly on the days you pick, monthly
    on a day or on a weekday of the month, or yearly, with an optional end date and run limit. It
    can be saved paused. The job type's id is looked up by its key on every create, because it
    differs between Tallyfy environments.
  - **A task job's deadline depends on how often it runs.** A Once task job takes a fixed
    Deadline. A Recurring one takes **Due After**, and each task it creates is due that long after
    it is created; the API refuses a fixed deadline on a repeating job (api-v2 #10872). A Tallyfy
    version whose create-task rules lack `deadline_offset` gets a message before anything is
    created.
  - **A launch job** takes a blueprint, an optional process name, and kickoff values resolved and
    encoded exactly as Process: Launch does them.
  - **Get Many** can list only the jobs the connected user created (`created_by=me`).
  - **Update, Pause and Resume** read the job and send it all back with the change, because the
    API takes no partial update and has no pause or resume route. A finished job keeps its
    `completed` status, the only one the API accepts for it.
  - **A job the connected user may not manage reads as missing.** api-v2 answers it with the same
    404 as a job that does not exist (api-v2 #10896), so the node's message says both.
  - Weekdays are sent in both forms the API has used, the list `days_of_week` (api-v2 #8974) and
    the single `day_of_week`, and each version ignores the one it does not know.
  - Each operation outputs the job, or each job or history entry, without the API's `data`
    envelope.


### Fixed
- **Get Many now honours Limit, and Return All returns every page.** The node sent the page size
  as `limit`, which every Tallyfy list ignores in favour of `per_page`, so most lists returned 10
  rows whatever the Limit said. Return All waited for a `has_more_pages` key the API never sends,
  so it stopped after the first page. The node now sends `per_page` with the limit, and Return All
  asks for 100 rows a page and stops at `total_pages`. Get My Tasks, Get User Tasks and Get Guest
  Tasks, whose Return All never paged at all, page the same way. Measured on staging across
  eleven list endpoints before the change. (#55)

## [1.2.1] - 2026-10-23

**1.2.0 was tagged but never published, so 1.2.1 is the first release on npm that carries
everything listed under 1.2.0 below,** including its need for n8n 1.85.0 or later. Nothing in the
nodes changed between the two. The `v1.2.0` tag started the release workflow, which stopped at
its pack contents check, before the publish step, so npm kept serving 1.1.3 (Release run
39905616620, #52). The workflow installed the newest npm, 12.2.1, and npm 12 prints
`npm pack --json` in a different shape from the npm 10 that every pull request ran, so the check
could not read the file list and refused. The `v1.2.0` tag stays as the record of that run.

### Fixed
- `scripts/check-pack-contents.sh` reads npm 12's `npm pack --dry-run --json` output, an object
  keyed by package name, as well as npm 10's one-element array and a bare object. It still
  refuses (exit 2) when the output describes no package or more than one, or when the one
  package has no file list. Measured on this package: npm 10.9.9 prints the array, and npm 12.0.2
  and 12.2.1 both print the keyed object. Seven new tests in
  `test/scripts/check-pack-contents.test.ts` run the real script with a stand-in `npm` first on
  PATH. Two use real npm output reprinted in npm 12's shape: a built package passes, and an
  unbuilt one fails naming all three entry points. One passes a bare object, and four refuse an
  object of two packages, an array of two, a package with no file list, and an empty object. (#52)

### Changed
- The release workflow installs npm 12.0.2 instead of `latest`, so a release no longer runs an
  npm that no pull request has run. 12.0.2 is the version that published 1.1.3 through trusted
  publishing with provenance. CI's `build` job now installs the same npm before `npm ci`, so the
  build and the pack check on every pull request run under the npm a release uses. A new test,
  `test/scripts/npm-pin.test.ts`, fails if `release.yml` pins anything but one exact version or if
  the two workflows pin different ones. (#52)

## [1.2.0] - 2026-10-23

Tagged on 2026-10-23 and never published: the release stopped at the pack contents check (see
1.2.1). Everything in this section first reached npm in 1.2.1.

**This version needs n8n 1.85.0 or later.** Both nodes now name their inputs and outputs with
`NodeConnectionTypes.Main`, as n8n's community node rules require, and they read that value at
runtime from the `n8n-workflow` package of the n8n they run in. `n8n-workflow` first exports
`NodeConnectionTypes` in its own 1.83.0; 1.82.0 has only the older `NodeConnectionType` enum.
n8n and `n8n-workflow` are numbered separately, and n8n 1.85.0 (released 2025-03-24) is the first
n8n that ships `n8n-workflow` 1.83.0: n8n 1.83.x ships 1.81.x and n8n 1.84.x ships 1.82.0. On an
older n8n the nodes fail to load. 1.1.3 does not use `NodeConnectionTypes`. The peer dependency
on `n8n-workflow` is now `*` (see Changed), so npm does not warn about this; this note and the
README are where it is stated.

Measured 2026-10-23 from the registry: the exports of every `n8n-workflow` tarball from 1.79.0 to
1.84.0, and the `n8n-workflow` dependency of all 1,216 published n8n versions that name one. With
the cut at n8n 1.85.0 every version falls on the right side of it; the same check with the cut
at 1.83.0 or at 1.86.0 finds exceptions, so it can fail.

Released as 1.2.0 by owner decision on 2026-10-22. Until then this section was `## [Unreleased]`
and said the next release would be 1.1.4.

### Added
- **The Tallyfy node can now be used as a tool by an n8n AI Agent.** It declares
  `usableAsTool: true`. n8n no longer has the `N8N_COMMUNITY_PACKAGES_ALLOW_TOOL_USAGE`
  environment switch, so without this flag the agent could not offer the node at all. (#4)
- Both nodes ship a codex file that files them under the **Productivity** category and links the
  Tallyfy n8n documentation. The **Tallyfy API** credential declares its own icon, as n8n's rules
  require; n8n already showed the node's icon for it, so it looks the same. (#4)

### Fixed
- Form field **Update Value** with **As Guest** now sends the guest's access code, which is
  what api-v2 finds the guest by on `POST guests/{guest}/form-field/value`. It used to send the
  guest's email, which never matched (api-v2 answers 404 for it since api-v2 #8955, and failed
  for every caller before). The field is now **Guest Code** (masked) in place of **Guest Email**;
  an email or an empty code stops the node with a message before any request, so a workflow
  saved with the old field says what to change. The operation's description names who may write
  a value and when (an administrator on a task field only while the task is active, the owner and
  assignees only while the process or task is active, any guest on a task field of a public
  process, while a kick-off field still needs an assigned guest; 403 for anyone else) and that
  a value on an archived process or task is read only (422). Its output is the response's
  `data` object, unwrapped when api-v2 sends one, so the output is the value whether or not the
  API has #8955. (#47)
- A kick-off choice **option ID** carrying surrounding whitespace now resolves the same way on
  all three field types, matching how the text passes already behaved. `" 2 "` against an option
  `{id: 2, ...}` used to throw on `dropdown` (`no dropdown option matches " 2 "`), resolve on
  `multi-select` (its input is trimmed before either pass runs), and pass straight through
  unresolved on `radio` (a value api-v2 then rejects) - one caller, one padded id, three different
  answers depending on the field type. `resolveChoiceOption` now trims the id arm itself, once,
  so every caller gets the same answer regardless of whether it happened to trim before calling
  in. `radio`'s existing behaviour on a genuinely unmatched value, raw passthrough and no throw,
  is unchanged. This one **does** affect users today: the realistic trigger is a caller building a
  kick-off value by string concatenation and leaving a space in. (`d23d0ea`, #30 via PR #33)

  Filed under `## [1.1.3]` when it landed, which was wrong - `d23d0ea` is not an ancestor of the
  `v1.1.3` tag (control on the same invocation: `8169358`, PR #29, is). Moved here 2026-08-22.

### Changed
- **Rebuilt on `@n8n/node-cli` 0.52.5, the toolchain n8n requires for a verified community
  node, and the rules it enforces changed what people see in the editor.** (#4) No saved workflow
  breaks: no parameter was renamed or removed, no stored option value changed, and no default
  changed. That was measured, not assumed: the node descriptions from `main` and from this change
  were loaded side by side and all 139 Tallyfy, 8 Tallyfy Trigger and 3 credential parameters
  compared by name, type, default, label, option value, option label and action text. The only
  differences are the ones listed here.

  - **Dropdowns are in alphabetical order.** The Resource list, the Operation list of all 12
    resources, Field Type on Form Field > Update Value, Search In on Search > Global Search, and
    Status and Sort under Filters. So are three Add Field menus: Task > Update Properties, the
    Additional Fields of Task > Create One-Off and Complete, and Task > Update Process Task. Only
    the order on screen moved; workflows store the option value, which did not change, so a saved
    workflow opens with the same selections.
  - **Tag > Create and Update: Color is a colour picker** instead of a text box. Same parameter
    name, and it still stores a hex string, so a saved value is kept and sent as before.
  - **Six validation failures now throw `NodeOperationError` instead of a plain `Error`**: a
    kick-off entry naming no field on Process > Launch, a dropdown or multi-select kick-off value
    matching no option, Form Field > Update Dropdown Options on a field the step does not have,
    and Form Field > Update Kickoff Field or Reorder Kickoff Fields naming a field the template
    does not have. The message text is exactly the same, so Continue On Fail output (the `error`
    field) and anything that matches on the message are unaffected. What differs: the error names
    the item that failed, it is warning level, and anything that tests the error's class or name
    sees `NodeOperationError` where it saw `Error`. Any other unexpected failure inside an item,
    such as invalid JSON typed into a JSON field, is now a `NodeOperationError` for that item with
    the same message. API failures were already `NodeApiError` and are rethrown as the very same
    object, so their status code and response are untouched.
  - **Every output item is linked to the input item that produced it** (`pairedItem`), including
    the error item under Continue On Fail, so expressions such as `$('Tallyfy').item` resolve in
    later nodes. This only adds information.
  - **Task > Create One-Off reads "Create a standalone task" in the actions panel.** It read
    "Create one off task", the result of an earlier lint autofix stripping the hyphen. n8n's
    action casing rule rejects any hyphen, so "Create one-off task" cannot come back; the new text
    is the operation's own description. Display only.
  - **Tallyfy Trigger logs what it used to swallow.** If listing existing webhook watchers fails,
    that is logged at debug level and the trigger still creates a new watcher as before. If
    removing a watcher fails on deactivation, n8n now logs a warning naming the watcher, because
    Tallyfy would otherwise keep posting to a URL nobody listens on; deactivation still never
    blocks. A failure creating the watcher, other than the existing 403 message, is rethrown as
    the same `NodeApiError` or wrapped in a `NodeOperationError` with the same message.
  - **The `n8n-workflow` peer dependency is `*`**, as n8n's verification rules require, where it
    was `^2.16.0`. n8n removes peer dependencies before it installs a community package, so this
    changes nothing inside n8n; it only stops npm warning about the range elsewhere.
  - **Files moved inside the package.** The trigger is at `dist/nodes/TallyfyTrigger/` and the icon
    at `dist/icons/`, and the tarball gains the two codex files and the `dist/package.json` that
    `n8n-node build` emits. Workflows refer to nodes as `n8n-nodes-tallyfy.tallyfy` and
    `n8n-nodes-tallyfy.tallyfyTrigger`, never by file path, so the move does not affect them.

- The seven lint rules `.eslintrc.json` switched off are dealt with, and the file is gone. (#4)
  Five are on and satisfied: the three option sorting rules, the colour widget rule and the error
  class rule, which produced the changes above. Two stay off because n8n's own default config
  switches them off, and strict mode requires that config unmodified:
  `node-param-type-options-max-value-present` (n8n's reason: "Sometimes the 3rd party API does
  have a maximum limit, so maxValue is valid") and `cred-class-field-documentation-url-miscased`
  ("Not valid for community nodes"). So the two Limit caps of 100, on Get Many and on the trigger,
  stay, and the credential's documentation URL is unchanged. n8n's newer community node rules
  also required `NodeConnectionTypes.Main` for inputs and outputs (the same value, `main`), the
  `{ light, dark }` icon form (the solid Tallyfy tile fills both slots), and no `any` types.

- **Build and lint run through `@n8n/node-cli`.** `npm run build` is
  `scripts/check-tsconfig-includes.sh && n8n-node build && scripts/check-icons.sh`, and
  `npm run lint` is `n8n-node lint`: ESLint 9 over the whole repository with n8n's community node
  rules, in strict mode, so it fails if `eslint.config.mjs` differs from n8n's default at all.
  gulp, `build.sh`, ESLint 8 and `.eslintrc.json` are gone. Every existing gate still runs:
  the CHANGELOG, version sync and pack contents checks are unchanged, `check-icons.sh` now
  compares `icons/` with `dist/icons/` because that is where the icon lives and where
  `n8n-node build` copies it, and `check-tsconfig-includes.sh` was fixed (next entry). Test files
  carry a file-level ESLint directive for the four rules that guard code running inside n8n
  (restricted imports, restricted globals, `child_process`, raw rethrows): they are Jest tests that
  never ship, and n8n's verification scan does not lint them. (#4)

- `scripts/check-tsconfig-includes.sh` now counts a `.json` include the way tsc does. It resolved
  every pattern with empty compiler options, so with `resolveJsonModule` off it counted any
  `.json` pattern as matching 0 files even while tsc compiled them, and the node-cli tsconfig's
  `nodes/**/*.json` and `package.json` turned a correct tree red. It now uses each config's
  effective options, `extends` included. One new test runs it against tsc's own file list with the
  option on and off, another covers the option arriving through `extends`, and reverting the fix
  fails both of them plus the three real-repository checks. (#4)

- Dev dependencies refreshed for the Dependabot alerts in #32: `n8n-workflow` 2.43.5 (the n8n
  stable line, measured with `npm view n8n@stable`), ESLint 9 in place of 8, the newest
  TypeScript 5.9, Prettier 3 and ts-jest 29 releases, and a fresh lock file, with gulp removed.
  Jest stays on 29: no alert needed 30. Of the 23 alerts open on 2026-10-18, 19 have no vulnerable copy left in the
  new lock file. Four remain: handlebars 4.7.9 (two alerts) and uuid 10.0.0 are pinned inside
  `@n8n/node-cli`'s own dependencies, and npm `overrides` cannot lift them because n8n's
  verification rules forbid that field; sprintf-js has no patched release. All are development
  only and none ships in the package, which still has no runtime dependencies. (Part of #32)

- The release gate now checks that a version's CHANGELOG section has entries under it, not only
  that its heading exists. `scripts/check-changelog.sh` stopped at the heading, so a bare
  `## [1.1.4]` with nothing beneath it passed, and the release would have shipped with its notes
  still filed under the previous version. Measured in both directions before the fix: an empty
  section under a correct heading exited 0, and a missing heading exited 1, so the gate was alive
  and blind only to the case that mattered. (#35)

- `package-lock.json` now states the version this package actually is. Its two root version
  fields both read `1.1.1` while `package.json` read `1.1.3`, because the lock was never
  regenerated when the version was bumped through 1.1.2 and 1.1.3. Fixed by regenerating with
  `npm install --package-lock-only`, which changed exactly those two lines and nothing else: 798
  package entries before and after, and the two documents are identical once only those two
  fields are normalised, checked against a control that reports a difference when one nested
  dependency version is perturbed. No dependency was bumped. (#39)

  Nothing was broken by this and no release failed because of it. `npm ci` does not look at the
  root version field: run against the drifted pair it exited 0 and installed 797 packages, while
  the control on the same command, `package.json` asking for jest `^28.0.0` against a lock
  pinning `29.7.0`, exited 1 with `EUSAGE` and named the sync requirement. What it did mean is
  that the lock file inside the published 1.1.2 and 1.1.3 tarballs stated a version those
  packages were not.

- A new gate, `scripts/check-version-sync.sh`, fails when `package.json` and either of
  `package-lock.json`'s root version fields disagree. It runs on every push and pull request via
  the new `.github/workflows/version-sync.yml`, and again in `release.yml` before `npm ci` as the
  backstop on the one path that publishes. Shown in both directions on the same run: the real
  pre-fix pair read off `origin/main` exits 1, the fixed pair exits 0, and reintroducing the drift
  fails exactly one test in `test/scripts/check-version-sync.test.ts`, the regression lock, with
  the other 13 still green. It refuses to answer, exit 2, rather than passing when a version field
  is absent or not a string, because all three reading empty would otherwise compare equal and the
  gate would report OK forever. (#39)

  This is also the repo's first workflow that runs on anything other than a `v*` tag. Until now
  `release.yml` was the only workflow, so a pull request produced no checks at all and every gate
  the repo had fired for the first time during the publish itself. Lint, typecheck, the full test
  suite and the build followed shortly after in `.github/workflows/ci.yml` (`1b9fff2`, PR #42),
  which this sentence said was "still not wired up" until 2026-08-29.

- `npm run build` now fails when the icon copy produces nothing. It is
  `tsc && gulp build:icons && scripts/check-icons.sh`, and it was the first two of those only.
  `gulp build:icons` is `src('nodes/**/*.svg').pipe(dest('dist/nodes'))`; a glob with magic
  characters does not error when it matches nothing, so gulp copied zero files and exited 0, and
  the build exited 0 with it. A `v*` tag push is an irreversible public npm publish and it runs
  that build, so the release path could ship a package whose node has no icon and report success.
  The build passing told you the build ran, not that it produced anything. (#43)

  Shown in both directions on the same run, from a clean `dist` each time. With the glob pointed
  at `nodes/**/*.svg.notreal`, `npm run build` exits **1** and names the icon that was not copied,
  where before this change the identical tree exited **0** with zero svg under `dist/nodes`. With
  the glob untouched it exits **0** and copies 1 of 1. Restoring the glob returns it to 0, which
  is the control that separates a working gate from one that refuses everything.

  The assertion is on the output, not on gulp's exit code, because the exit code is the thing that
  was wrong. `scripts/check-icons.sh` compares the set of `*.svg` relative paths under `dist/nodes`
  against the set under `nodes`, so it also catches a stale output tree holding the same number of
  differently named files, which a bare count would pass. It refuses to answer, exit 2, rather than
  passing when there are no source icons, because zero output files equal zero source files and an
  unguarded comparison would report OK forever. Exit codes match the sibling gates: 0 agree,
  1 disagree, 2 could not answer.

  It runs in three places: `package.json`'s `build`, so every build including `prepublishOnly` and
  any build run by hand is covered; `.github/workflows/ci.yml`, which now calls the script instead
  of the inline block it carried, so the two cannot drift; and `.github/workflows/release.yml`
  immediately after its `Build` step, as the backstop on the one path that is irreversible, since a
  tag can be cut from a commit that never ran CI. Its behaviour is proven offline by
  `test/scripts/check-icons.test.ts` (14 tests), because a step in `release.yml` can only be
  exercised by pushing a tag and that publishes.

  Two other places in the build have the same shape, both measured on 2026-08-29 rather than
  assumed. Neither was fixed here; **both were fixed shortly afterwards under #45**, see the entry
  below. They are left described as they stood, because the point is that a glob which silently
  matches nothing is rarely alone:

  - **`tsconfig.json`'s `include` list.** `tsc` raises TS18003 only when **every** include matches
    nothing (measured: rc 2). One include matching nothing among several is silent (measured:
    rc 0). `nodes/**/*.json` matches zero files today, so that is a live instance with no
    consequence, and a rename of `nodes/` would silently compile `credentials/` alone.
  - **`npm pack` with `files: ["dist"]`.** With no `dist` directory at all, `npm pack --dry-run`
    exits **0** and builds a four file tarball carrying no code, against fourteen files when `dist`
    is present. On the release path this is now closed as a side effect, since `check-icons.sh`
    exits 2 when the output directory is absent, but `npm pack` run by hand is still not guarded.

  Two that are **not** the same shape, checked on the same sweep so the list is not one sided:
  `jest` exits 1 with "No tests found" when its pattern matches nothing (`passWithNoTests` is not
  set), and `eslint` exits 2 with "No files matching the pattern" on a directory holding nothing
  lintable. Both fail closed.

- The two remaining places the #43 entry above left open are now closed, with a gate each, and
  `tsconfig.json` no longer carries a pattern that matches nothing. (#45)

  **A tsconfig `include` matching nothing.** `tsc` raises TS18003 "No inputs were found" only when
  **every** include pattern matches nothing. One dead pattern among several is silent and the
  compile exits 0. Re-derived 2026-08-30 with all three arms on one invocation, rather than
  carried over from the #43 measurement: two real includes plus one bogus one gave **rc 0** and no
  output, a single bogus include gave **rc 2** and TS18003, and a single real include gave rc 0.
  The middle arm is what proves `tsc` can complain at all, and neither control alone separates the
  two cases. `tsconfig.json`'s `nodes/**/*.json` was the live instance, matching 0 files
  (`find nodes -name '*.json' -type f` returned 0, against a positive control of `nodes/**/*.ts`
  returning 2 through the same probe). It is removed, which changes nothing that is compiled:
  `tsc --listFilesOnly` reports the same 3 files before and after, and `resolveJsonModule` pulls an
  imported `.json` into the program without it being in `include`.

  The consequence that gate protects against is a rename or move of `nodes/`: `nodes/**/*.ts`
  would match nothing, `credentials/**/*.ts` would keep the input set non-empty so TS18003 never
  fires, and `tsc` would emit no node at all while exiting 0, leaving `package.json`'s `n8n.nodes`
  naming two files that do not exist.

  `scripts/check-tsconfig-includes.sh` asks TypeScript's own resolver rather than reimplementing
  its glob rules: `ts.getParsedCommandLineOfConfigFile` reads each config, jsonc comments and
  `extends` included, then each include pattern is put through `ts.parseJsonConfigFileContent` on
  its own carrying the config's effective `exclude`, and the resulting `fileNames` are counted. So
  a pattern whose every match is excluded counts as zero, which is correct. It **discovers** every
  `tsconfig*.json` in the repository root rather than holding a literal list, so a config added
  later is covered without editing it.

  **`npm pack` with no `dist`.** `scripts/check-pack-contents.sh` asserts the tarball **contents**,
  never `npm pack`'s exit code, because the exit code is the thing that is wrong. It requires every
  path under `package.json`'s `n8n.nodes` and `n8n.credentials` to appear in the manifest
  `npm pack --dry-run --json` produces, named rather than counted. "The tarball holds a `.js`"
  would not do: `index.js` is at the package root and npm always includes the file named by `main`,
  so that assertion passes on the four-entry tarball an unbuilt tree produces.

  Both gates were shown in **both directions on the same run**. `check-tsconfig-includes.sh` exits
  **1** on the tree carrying `nodes/**/*.json` and names it, and **0** once it is removed;
  reintroducing the pattern by hand into a copy of the tree returns it to 1. `check-pack-contents.sh`
  exits **0** on the built tree, reporting all 3 declared entry points present in a 14 file tarball,
  and **1** on the same tree with `dist` removed, naming all three missing paths against a listing of
  the 4 files that would actually ship. Each refuses to answer, **exit 2**, rather than passing when
  its input set is empty: no config declaring an `include`, and no declared entry point respectively,
  because in both cases the comparison would otherwise succeed while examining nothing. Exit codes
  match the sibling gates: 0 agree, 1 disagree, 2 could not answer.

  Between them they run in five places. `check-tsconfig-includes.sh` runs first in `package.json`'s
  `build`, so it fails in a second rather than after a full compile; in `ci.yml`'s `typecheck` job;
  and in `release.yml` right after `npm ci`. `check-pack-contents.sh` runs in `package.json`'s
  `prepublishOnly` after the build, which closes the last unguarded path the #43 entry named,
  `npm publish` run by hand from a tree that was never built; in `ci.yml`'s `build` job; and in
  `release.yml` after its `Build` step. Their behaviour is proven offline by
  `test/scripts/check-tsconfig-includes.test.ts` (18 tests) and
  `test/scripts/check-pack-contents.test.ts` (14 tests), because a step in `release.yml` can only
  be exercised by pushing a `v*` tag and that publishes.

## [1.1.3] - 2026-08-10

✅ **PUBLISHED 2026-08-21** (tag `v1.1.3` at `e1094fea`, by the owner directly, `#21` closed the
same day). This section said "Prepared but **not yet published**... npm `latest` is still 1.1.2"
until 2026-08-22, and that was already a day stale when a session next read it - `npm view
n8n-nodes-tallyfy version` and the registry `dist-tags.latest` both read `1.1.3`. The heading date
above is left as **2026-08-10**, when the version was first declared on `main` (#24/PR #25), on
purpose, rather than silently rewritten to the real release date - see the entries this section
already has below for why a number gets corrected in place with a note rather than overwritten.
Covers `c21d7e6..e1094fea`, which is every entry below (the `c21d7e6..8169358` this line used to
give stopped two docs-only commits short of what the tag actually points at).

⚠️ **This section is CLOSED. Nothing may be added to it.** Everything here shipped in the
`v1.1.3` tag; work that has not shipped goes under `## [Unreleased]` above, per the discipline
entry there. From 2026-08-21 to 2026-08-22 `main` did accumulate under this heading, which is how
the `#30` fix ended up filed against a release that does not contain it (tallyfy/n8n#35), and the
paragraph here used to describe that as the convention and point at a "CHANGELOG-discipline entry
below" that did not exist - grepping the file for it returned only the reference itself. The
convention is now written down, above, and this heading is no longer where work in progress goes.

Do not restate the number of fixes here. It has now decayed twice: this paragraph said "two" while
three were listed, was corrected to three in `d68dfe5`, and was wrong again within two days when
PR #29 landed. Read the list.

### Fixed
- A seat-limit refusal now explains itself. When api-v2 answers `409 SEAT_POOL_EXHAUSTED`, the node
  surfaces a sentence naming the pool that is actually full and what an admin can do about it,
  instead of a bare "409 - Conflict". (`d2224ba`, #12 via PR #13)

  The wording is byte-identical to the Zapier and Workato connectors, so one customer reaching
  Tallyfy through two tools does not get two descriptions of the same billing state. Re-verified
  2026-08-10 by executing `tallyfy/middleware`'s `seatPoolExhaustedMessage` and substituting into
  the template literal read straight out of `Tallyfy.node.ts`, across four payload shapes (both
  fields present, `pool_type` missing, `message` missing, both missing): all four SHA-256 identical,
  with a negative control confirming the comparison could report a difference.

  ⚠️ **Not reachable in production yet.** api-v2 does not emit this shape until
  `allocated_seats_model_active` is flipped (tallyfy/api-v2#9143, still open), so this message
  cannot fire for a customer today. It ships now so it is in place when that lands.
- Kick-off `radio` values now match a template option when they differ only by letter case or
  surrounding whitespace, and the option's canonical text is sent. Dropdown and multi-select have
  behaved this way since 1.1.2; radio was still comparing literally, so a case-different radio
  value was rejected here while the CLI, MCP and Celigo accepted it. This one **does** affect users
  today. (`dd426b5`, #22 via PR #23)
- Kick-off `dropdown` and `multi-select` values now also accept an option's **ID**, not only its
  text, as `radio` already did. Passing `2` where the template's option is named "Gold" used to
  resolve for radio and throw for dropdown, so the same id gave two different answers depending on
  the field type. The option's own canonical value is still what gets sent, and a value matching
  neither an option text nor an id still throws. This one **does** affect users today.
  (`dd976e8`, #26 via PR #27)

  ⚠️ This cited `5f8eaec` until 2026-08-22, which is the PR's own branch commit and is **not on
  `main` at all** (`git branch -r --contains 5f8eaec` returns only `origin/fix/178-option-id-parity`).
  The repo squash-merges, so the SHA that landed is `dd976e8` and it IS in the tag. Noticed while
  running `--is-ancestor` over every commit this section cites for tallyfy/n8n#35: a branch SHA
  answers "not in the release" for the same reason a genuinely unreleased commit does, so the
  probe cannot tell them apart on its own and the fix here was real while this one was a
  mis-citation. Cite the landed commit, not the branch commit.
- A kick-off choice whose value matches one option's **text** and a different option's **ID** now
  resolves to the text match, every time, rather than to whichever of the two the template happened
  to list first. `encodeKickoffValue` ran its exact-text arm and its option-ID arm inside a single
  `find`, so both arms were evaluated against option A before option B was considered at all. With
  options `[{id: 9, text: "Gold"}, {id: 1, text: "9"}]` and the value `"9"`, the node sent Gold.

  This one **does** affect users today, and it is the worst failure mode in this release, because
  nothing reports it: api-v2 cross-checks id against text, both candidate pairs are internally
  consistent, so it accepts either encoding and the caller silently gets the wrong option. All three
  choice branches now run a complete exact-text pass, then a complete case-insensitive trimmed pass,
  then the ID pass, through one shared `resolveChoiceOption`. Verified by running the old and new
  encoders side by side over 33 unambiguous cases for byte-identical output, with a control over the
  colliding set where the two must and do disagree, so the agreement is not vacuous. Wire encodings
  are untouched. (`8169358`, PR #29)

### Changed
- The release workflow fails when the tag being pushed has no matching CHANGELOG heading, and
  `npm test` fails the same way as soon as `package.json` is bumped without one. 1.1.0, 1.1.1 and
  1.1.2 all shipped unrecorded because the step appeared in only one of the two publishing
  procedures, and nothing enforced either. (`aa343a8`, #19 via PR #20)
- The `formField:updateValue` live tripwire now says what its red run means, so a deliberate signal
  is not mistaken for a regression. (`a26e3b2`)

## [1.1.2] - 2026-08-08

First release published by CI, via npm trusted publishing (OIDC) with SLSA provenance. Covers
`ae00eae..c21d7e6`.

### Fixed
- Kick-off (prerun) dropdown and multi-select values now match a template option when they differ
  only by letter case or surrounding whitespace, and the option's own canonical text is sent rather
  than the raw input. A value matching no option still throws and lists the valid choices, so
  nothing is dropped silently. Brings the node to parity with Zapier, Workato, Celigo, the Tallyfy
  CLI and the MCP server. (`47c0225`, middleware #178)

### Changed
- The Form Field ID help text and the `formField:updateValue` handler now document the
  CaptureValue ID precondition on run-level fields, and a live tripwire pins the current api-v2
  behaviour so the node side is not blamed for a server-side gap. The run-level fix itself belongs
  in api-v2 and is still open. (`6d8dfcd`, #9)
- The release workflow gates the publish on the test suite. (`27c1d6f`, #4)
- Publishing moved from a long-lived `NPM_TOKEN` to npm trusted publishing (OIDC). The workflow
  now holds no publish credential and the repo has no secrets. (`2f5d678`, #15 via PR #16)
- Added `.github/CODEOWNERS`. (`aa22467`, #11)

## [1.0.0] - 2025-08-02

### Added
- Initial release of the Tallyfy node for n8n
- Support for Blueprint (Process Template) operations:
  - Get, Get Many, Create, Update, Delete
- Support for Process (Run) operations:
  - Launch, Get, Get Many, Update, Delete
- Support for Task operations:
  - Complete, Get, Get Many, Create, Update
- Support for Comment operations:
  - Create, Update, Delete
- Support for User operations:
  - Get Current, Get, Get Many, Invite
- Support for Guest operations:
  - Create, Get, Get Many, Update, Delete
- Authentication via Personal Access Token
- Automatic inclusion of required X-Tallyfy-Client header
- Comprehensive error handling
- Pagination support for list operations
- Filtering and sorting capabilities
- Full TypeScript implementation
- MIT License