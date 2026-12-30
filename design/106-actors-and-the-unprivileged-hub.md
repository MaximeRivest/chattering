# 106 · Actors, and the hub that owns nobody's files

*2026-10-26. Follows design/105 ("Each person runs as their own computer
account") and design/46 ("Team scale: the one architectural fact").
Modules: `person-ops.js` (the operations), `account-host.js` (runs them as a
person), `server.js` (`localActor`, `actorOf`, `actorForPath`,
`viewerIo`, `REACHES`), `policy.js` (`ACCOUNT_ROUTES`). Tests:
`accounts-e2e` (both tests: a real second account, through the real sudo
rule), `accounts`, `queue-opened-mid-run`.*

## The problem, plainly

Chattering's server runs as one account (the owner's, on lambda) and did
everything for everyone with that account's rights: it opened files in
about 620 places and started programs (git, rat, Pi) in about 60 more,
with nothing in between deciding *as whom*. When people got accounts of
their own (design/105), a gate at the door refused every route not yet
converted to act as them. Lilly met the refusals one by one: artifacts,
pictures, documents, notebooks, git views, projects.

## What an expert builds, and what they reject

The design every serious multi-user system converges on is
**privilege separation with a hub**: JupyterHub (a hub, and a single-user
server per person, as that person), OpenSSH (an unprivileged monitor and a
child per user), Gitea and GitHub (git runs as the service that owns the
repositories; requesters are authorised by the app). Applied here:

1. **The hub owns nobody's files.** It keeps its own records (index,
   notes, settings, its caches) and never opens a person's file with its
   own rights.
2. **Work on someone's files and programs is done by a process running as
   them** (`account-host.js`, one per person; Pi workers and rat through
   their walls). Linux decides what it may touch, as for any program of
   theirs.
3. **Whole operations cross the boundary, not system calls**
   (`person-ops.js`): "run git", "list these folders", "keep this plot",
   "undo this setup". One table, the same code everywhere: the hub runs it
   in-process for its own account, a person's host runs it as them.
4. **One path for everyone.** A route asks for an *actor*, never "the
   owner's way" and "everyone else's way": `actorOf(identity)` for what a
   requester does, `actorForPath(p)` for work that belongs to the owner of
   a path.

Rejected, with the reason:

- *Check "may Lilly open this?", then open it with the server's rights.*
  The confused deputy: between the check and the open, a link of hers can
  aim the open at the server's own secrets. Proposed in this conversation
  as "one central check"; withdrawn.
- *A transparent file-system proxy (every `fs` call, in every module,
  silently routed to the person's host).* "A note on distributed
  computing" (Waldo et al., 1994): a remote call is not a local one; it is
  slower, it fails half-way, and synchronous calls (318 of them in
  server.js) cannot be remoted at all. It also hides the trust boundary in
  a monkey-patch nobody can audit.
- *A per-person copy of the whole server* (islands): loses the one hub
  (presence, sharing, the owner's view) a household and a company want
  (design/105 rejected it for the same reason).

## Whose rights, decided once

| Work | Done as | Why |
|---|---|---|
| Reading, saving, listing a person's files for a request | the requester (`actorOf`) | Linux answers per person; a requester gets nothing their account could not open |
| Git (history, docs, commits, line attribution) and git metadata | the repository's owner (`actorForPath`) | git reads the repository's config and runs its hooks: only its owner may run them; git itself refuses foreign repositories |
| Saved file history (versions, what a step changed) | the requester's own store | each person's agents keep theirs, in their home |
| Kernels, notebooks | the requester's own rat, through their walls | their environments, their kernels |
| Background upkeep (indexes, project folders) | the path's owner | no request, no requester |

Git run as the owner could show a requester a repository Linux keeps from
them. `REACHES` closes that: for someone on their own account, a
repository, project folder or file a route names must be one their own
account can read (asked as them, through their host), and the repository
list holds only those.

## Where things stand (2026-10-26)

Done as the person, each tested end to end as a real second account
(`accounts-e2e`):

- runs, forks, commands, the live terminal, reading and saving files,
  viewing media, the Files browser and its search (design/105);
- artifacts and the preview address, versions from their own history;
- a conversation's pictures, recorded edits, what its steps changed, the
  file now, the system prompt their agent saw;
- the composer's @ files and snippets;
- Markdown documents (save, create, commit with their own git identity,
  pictures beside them, line attribution), notes;
- Files: rename, copy, delete into their own "recently deleted", restore;
  HTML previews and their assets;
- git: repository list, history, commits, changes between commits,
  project history and documents, "touched", history scope;
- notebooks: run, cancel, input, doctor, kernels, variables, plots and
  displays, keeping outputs, following kernels, the conversation's
  notebooks;
- projects: the folder pickers, create, add, undo setup, areas, README;
- "ask about this file".

Every agent's own program (Claude Code, Codex in its program and in
Chattering's box, Antigravity, Muse Code), Codex's menus, moving a
conversation to another agent, and since the same day everything that was
still refused (reviews, links and shared editing, publications, delegated
work, the editor's AI commands, notebooks from answers, vouching, file
feedback, AI programs) run as the person: design/108.

Still refused to people on their own account, on purpose: what acts on the
desktop of the computer the server runs on (`/api/conversation/send` and
`act`, which type into a terminal window there; `/api/path/action`, which
opens a file there). Their own program in Chattering is how they type into
an agent.

Known remaining reads with the hub's rights, outside routes: the project
file watchers and the file ledger's backfill (`updateWatchedProjectFile`,
`ledgerIngestRepo`) read changed files of watched project folders; the
search index reads transcripts through `accounts.openOwned` (safe: a file
the person owns, never a link). On lambda the hub can read shared project
folders through their ACLs, so these work today; under the unprivileged
hub they must move to the owner's host (a watch operation that pushes
events back).

## The guard: a ratchet (2026-10-26)

Until the hub runs as an account of its own, nothing in the language stops
new code from opening a file with the hub's rights: it works for the owner
and is broken, or unsafe, for everyone else. `scripts/disk-ratchet.js`
reads the hub's code with a real parser (acorn, vendored) and counts every
direct use of `fs` and `child_process` (aliases, destructured functions and
server.js's own wrappers included) in every module the hub loads, except
the code that runs as the person (`person-ops.js`, `account-host.js`).
`test/disk-ratchet.test.js` holds each place to its count in
`test/disk-ratchet-baseline.json`, which may only go down:

- a **place** is a module and its innermost named function, plus the
  route inside the request handler, so one new touch cannot hide behind
  one removed elsewhere (a single total would allow that);
- **more** in a place fails, naming the lines and saying what to do
  (an actor, a new operation in `person-ops.js`, or a `// hub-own:
  <reason>` mark for the hub's own records); `--accept` raises it, for a
  reason the commit must give;
- **fewer** fails too, until locked in (`--update`): a gain that is not
  locked in can be spent again unseen;
- the test checks the guard itself (each way of touching files is seen;
  comments, strings and constants are not; marks need a reason), and that
  it looks at the hub's modules and only those.

Baseline at its start: 1,209 touches in 605 places across 158 modules
(649 in server.js). Many are legitimately the hub's own records; they get
`hub-own` marks as they are reviewed, which takes them out of the count
and leaves, in the end, exactly the list the cutover below must move.

Stated gap: a call to an existing library function that itself touches
the disk (`fileOps.renameEntry`, `inkNotes.create`) counts inside that
library, not at the new call site. Following calls across modules would
need a call graph; the cutover closes the gap for good, because then
Linux refuses what the guard cannot see.

## The end state: an unprivileged hub

The same code, a second deployment mode (design/46): the hub runs as a
system account `chattering` with nothing of its own but
`/var/lib/chattering` (its data, config, cache, notes, mirrors), and
**every** person, the owner included, works through `chattering-as`.
Then a route that forgets to ask for an actor fails with "permission
denied" instead of reading someone's file: the operating system enforces
what today is enforced by review and the gate. `ACCOUNT_ROUTES` then
disappears; the owner tier keeps administration, not file rights.

What the cutover needs, in order (implemented in [design/120-unprivileged-hub-cutover.md](120-unprivileged-hub-cutover.md), except desktop-session passthrough #6 which is deliberately refused on multi-tenant unprivileged servers and NixOS staging deployment #7–#8):

1. **Done (design/120):** Remaining routes made actor-aware and fail-closed (`blockedActor`), including multiplayer `collab.js` + `shares.js` (`noFollow`, `lastEditor` deletion attribution, active-viewer handoff, POSIX ACL preservation).
2. **Done (design/120):** Background work by path owner — host-pushed project file watchers (`watch.start`/`watch.stop`/`watch-change`), `watch.snapshot`, `project.walkFiles` (ledger backfill), `shares.inspect`, `folder.describe`, `agent.findNew`.
3. **Done (design/120):** Owner conversation sources run through `PEOPLE_DIR/<account>` + `asDeclared`/`openOwned` when `CHATTERING_UNPRIVILEGED_HUB=1`; personal `$HOME` sources are not mounted.
4. **Done (design/120):** Hub state root decoupled under `CHATTERING_HUB_DIR` (`/var/lib/chattering/{config,data,cache,notes,people,runtime}` + `config/pi-agent`), writing zero files to `$HOME`.
5. **Done (design/120):** Key proxy reads hub-owned `HUB_AGENT_DIR` and optionally delegates rotating OAuth refresh to a single account host (`keyProxyDelegateAccount` -> `auth.proxyProviders`/`auth.proxyToken`) with short-lived tokens in memory only.
6. **Deferred / refused in unprivileged mode:** Desktop actions on the owner's screen (`ACCOUNT_DESKTOP`, `sendGitFileFeedback`) are refused (`403`) in unprivileged-hub mode; see [design/120](120-unprivileged-hub-cutover.md) § 8.
7. **Operator deployment (documented in design/120 § 7):** NixOS/systemd unit as `chattering`, sudoers rule to `%chattering-people`, tmpfiles, verified via `GET /api/accounts/hub-status` / `node scripts/hub-status.js`.
8. **Operator rollout (documented in design/120 § 7):** Staging instance on another port, E2E suite against it, reversible cutover with rollback plan.

Each step keeps the household mode working; the last switch is one
deployment setting (`CHATTERING_UNPRIVILEGED_HUB=1`), reversible.
