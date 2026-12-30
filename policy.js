'use strict';
// policy.js — who may receive what from this server (design/69).
//
// Two exits carry data out: HTTP routes and the live event stream
// (/api/events). Both are closed by default. A route answers only the
// people its entry below names; an event reaches a browser only if the
// person behind it may see the conversation, project or file it is about.
// A route or an event type nobody classified goes to the owner tier alone
// (console, owner, admin), and test/policy.test.js fails until someone
// decides.
//
// Levels, from widest to narrowest:
//   guest  — anyone signed in, guests included. The handler, or the
//            `conversation` parameter declared here, checks the object: a
//            guest is inside one project and nowhere else (design/53).
//   member — anyone signed in who is not a guest: the household.
//   owner  — console, owner and admin: this machine's administrators.
//
// An entry is a level, or { level, conversation: '<query param>', right }
// when the route names a conversation in its query string: the gate
// checks that right on it before the handler runs, so a handler cannot
// forget. Bodies are read by handlers, so routes whose object is in the
// body check it there (assertCan).
//
// Keys are 'METHOD /path' or '/path' (any method); a key ending in '/*'
// covers everything under it. The most specific key wins.

const LEVELS = ['guest', 'member', 'owner'];
const OWNER_TIERS = ['console', 'owner', 'admin'];

const see = param => ({ level: 'guest', conversation: param, right: 'see' });

const ROUTES = {
  // ---- the app shell and who is here ----
  '/api/events': 'guest', // filtered per person: eventView below
  'GET /api/settings': 'guest', // secrets and connect links only for the owner tier
  'PUT /api/settings': 'owner',
  'POST /api/settings': 'owner',
  '/api/settings/background-ai': 'owner',
  '/api/settings/welcome': 'owner',
  'POST /api/settings/solo-onboarding': 'owner',
  // Safe one-click harness installer (design/131): installs allowlisted CLIs
  // into hub DATA_DIR/harnesses without sudo; owner/admin tier only.
  'GET /api/harnesses/catalog': 'owner',
  'POST /api/harnesses/install': 'owner',
  'GET /api/users': 'guest',
  'POST /api/users/*': 'guest', // a person edits their own profile; roster changes are checked in the handler
  '/api/users/avatar': 'guest',
  // People's own computer accounts (design/105, design/120): machine administration.
  'GET /api/accounts': 'owner',
  'GET /api/accounts/hub-status': 'owner',
  'POST /api/accounts/folder-move': 'owner',
  // Team setup wizard, SSO verification, offboarding, audit trail, backups (design/124),
  // and Zero-DNS Rockfrog Team Relay (/api/team/relay, /api/team/relay/claim, /api/team/relay/disconnect; design/129).
  '/api/team': 'owner',
  '/api/team/*': 'owner',
  // Unified Team & Personal Mobile QR + Desktop Companion onboarding (design/133): any non-guest member.
  'GET /api/team/mobile-qr': 'member',
  // Rockfrog Stateless One-Click OAuth Broker client routes (design/130): owner/admin only.
  'GET /api/team/connectors/oauth/providers': 'owner',
  'POST /api/team/connectors/oauth/start': 'owner',
  'GET /api/team/connectors/oauth/callback': 'owner',
  'POST /api/team/connectors/oauth/complete': 'owner',
  // Sharing a project's folder: the folder's owner or an administrator (checked in the handler).
  'POST /api/project/share': 'member',
  '/api/presence': 'guest',
  // Notifications (design/100): each person manages their own devices.
  '/api/push': 'guest',
  '/api/push/*': 'guest',
  '/api/themes': 'guest',
  '/api/themes.css': 'guest',
  '/api/models': 'guest',
  '/api/models/last': 'member',
  // Plan limits (design/109): each person sees their own plans; someone on
  // another's plans (a guest, the owner's models) only whether a model answers.
  'GET /api/plan-limits': 'guest',
  'GET /api/plan-limits/history': 'guest', // the handler: only plans the person sees in full
  // A Pi run of the person reports its replies' limit headers.
  'POST /api/plan-limits/observe': 'member',
  // Connecting this machine to an AI (design/73): accounts and keys are the
  // machine's, so only its administrators sign in, add servers or test.
  '/api/ai': 'owner',
  '/api/ai/*': 'owner',
  // Pluggable auxiliary AI services (design/123): members see capability status
  // and masked key presence; only administrators configure providers, keys, or probes.
  'GET /api/ai-services': 'member',
  'PUT /api/ai-services': 'owner',
  'POST /api/ai-services': 'owner',
  '/api/ai-services/*': 'owner',
  // Company AI Gateway & Per-Person Tool Credentials Vault (design/125):
  // administrators manage pooled keys, budgets, spend, circuit breakers & grants;
  // members read ONLY their own standing and manage ONLY their own private tool credentials.
  'GET /api/ai-gateway/my-standing': 'member',
  '/api/ai-gateway': 'owner',
  '/api/ai-gateway/*': 'owner',
  '/api/tool-credentials': 'member',
  '/api/tool-credentials/*': 'member',
  // Hosted app.rockfrog.ai Mode (design/134): per-user isolated BYO AI subscriptions
  // and zero-lock-in workspace export. Strictly scoped to req.identity.user.id in
  // the handler; never guests; never touches Hub owner credentials or other users.
  '/api/hosted/ai-accounts': 'member',
  '/api/hosted/ai-accounts/*': 'member',
  'GET /api/hosted/export': 'member',
  // The frog (design/102): it steers every conversation, and its event route
  // is how this computer's own scripts wake it. /api/navigator/ is its
  // first day's name. Owner only: one frog, the owner's, for now.
  '/api/frog/*': 'owner',
  '/api/navigator/*': 'owner',
  'GET /api/modes': 'guest',
  'PUT /api/modes': 'member',
  'POST /api/modes': 'member',
  '/api/modes/delete': 'member',
  '/api/jobs': 'guest', // filtered per person
  'GET /api/agent-read': 'guest', // filtered per person
  'POST /api/agent-read': 'guest', // each person's own list (2026-10-26); a guest marks only what they may see
  'POST /api/agent-read/group-name': 'member', // a model call naming a group of the list (design/96)
  // Per-person conversation Watch / Subscribe list (design/132): everyone may list their own permitted watches.
  'GET /api/watches': 'guest',
  'GET /api/recent-files': 'guest', // filtered per person
  // The household's open files (design/77); a guest keeps theirs in the browser.
  'GET /api/open-files': 'member',
  'POST /api/open-files': 'member',
  'POST /api/recent-files': 'member',
  '/api/handoff': 'member',

  // Chattering v2 unified chat engine (Master Notebook + per-account/guest Hands worker).
  // Guests are restricted inside the handler to their shared project and paths (assertPathAccess).
  '/api/v2/*': 'guest',
  '/api/v2/ws': 'guest',
  // Networked Remote Hands Bridge (design/122): personal laptop nodes & shared team GPU nodes.
  // Never guests/walled; personal nodes strictly bound to ownerUserId (not even admins);
  // team nodes require admin to enroll/manage and group membership to execute.
  '/api/v2/remote-nodes': 'member',
  '/api/v2/remote-nodes/*': 'member',

  // ---- conversations: object checked in the handler or declared here ----
  '/api/sessions': 'guest',
  '/api/session': 'guest',
  '/api/session/parts': 'guest', // the same conversation, checked in the handler
  '/api/tree': 'guest',
  '/api/search': 'guest',
  '/api/search/semantic': 'guest',
  '/api/search/semantic-status': 'member', // names the private semantic server
  '/api/related': 'guest',
  '/api/conversation/media': see('id'),
  '/api/conversation/context': see('id'),
  '/api/conversation/sysprompt': see('id'),
  '/api/conversation/diffs': see('id'),
  '/api/conversation/file-history': see('id'),
  '/api/conversation/file-event': see('id'),
  '/api/compare': see('id'),
  '/api/files/complete': see('id'),
  '/api/note': see('id'),
  '/api/conversation/draft-defaults': 'guest',
  '/api/conversation/context-preview': 'guest', // items gated where context is shaped
  // The context finder (design/110): every row gated in the handler (the
  // conversations, projects and files this person may see; the records'
  // notes for those who see all). A summary is a model call: not guests.
  'POST /api/context/find': 'guest',
  'GET /api/context/source': 'guest',
  'POST /api/context/summary': 'member',
  '/api/conversation/attached-context': 'guest', // act checked in the handler
  '/api/conversation/title': 'guest', // act checked in the handler
  '/api/conversation/retitle': 'guest',
  '/api/conversation/thinking': 'guest',
  '/api/conversation/agent-mode': 'guest', // act checked in the handler (agent-modes.js)
  // Claude subscriptions (claude-accounts.js): the owner's, and those of a
  // person on their own computer account (their own, in their home); the
  // handler refuses everyone else.
  '/api/conversation/claude-account': 'member',
  '/api/claude-accounts': 'member',
  '/api/claude-accounts/*': 'member',
  // Sign-ins with the other agents that answer beside Pi's models
  // (Antigravity, Muse Code) and Google Cloud without a key (design/114):
  // the owner's, and those of a person on their own computer account; the
  // handler refuses everyone else.
  '/api/agent-accounts': 'member',
  '/api/agent-accounts/*': 'member',
  '/api/conversation/handoff': 'guest', // act checked in the handler (harness/handoff.js)
  '/api/conversation/compact': 'guest',
  '/api/conversation/models': 'guest',
  '/api/conversation/reading': 'guest',
  // Work steps in plain words: the model reads only this conversation's steps.
  'POST /api/steps/plain': see('id'),
  '/api/conversation/send': 'guest',
  '/api/conversation/act': 'guest',
  '/api/node/send': 'guest',
  '/api/node/regenerate': 'guest',
  '/api/node/merge': 'guest',
  '/api/node/commands': 'guest', // act checked before loading session extensions
  'POST /api/node/compose': 'guest', // act checked in body; guest completion stays inside its sandbox
  // Codex (design/87) runs as this machine's account: not for guests.
  // The handlers check the conversation (see or act) as well.
  'GET /api/codex/menus': 'member',
  'GET /api/agy/menus': 'member',
  // An agent's own program, live (design/91). Guests too: the handlers say
  // per agent who may (walled people: Pi, inside their walls), check the
  // conversation (act) or the folder, and keep settings to the owner.
  '/api/live-terminal/*': 'guest',
  'PUT /api/codex/prefs': 'member',
  'POST /api/codex/release': 'member',
  'POST /api/codex/open-terminal': 'owner', // opens a window on this machine
  'PUT /api/agy/prefs': 'member',
  'POST /api/agy/open-terminal': 'owner', // opens a window on this machine
  '/api/branch': 'guest',
  '/api/fork': 'guest',
  '/api/run/abort': 'guest', // act on the run's conversation, checked in the handler
  '/api/run/ask-again': 'guest', // same: act on the run's conversation
  '/api/run/ui-input': 'guest',
  '/api/run/ui-response': 'guest',
  '/api/distill/start': 'guest',
  '/api/artifacts/config': 'guest',
  '/api/artifacts/resolve': 'guest',
  '/api/artifacts/widget': 'guest',
  '/api/artifacts/blob': 'guest',
  '/api/artifacts/declare': 'guest',
  'POST /api/artifacts/browser-link': 'member',
  // Artifact Gallery: fast project visual gallery, search, thumbnails, and curation.
  // Every item and thumbnail is filtered per requester (keyVisible + assertPathAccess).
  'GET /api/artifacts/gallery': 'guest',
  'GET /api/artifacts/search': 'guest',
  '/api/artifacts/thumb': 'guest',
  'POST /api/artifacts/thumb/request': 'guest',
  'POST /api/artifacts/thumb/custom': 'member',
  'POST /api/artifacts/meta': 'member',
  'POST /api/artifacts/promote': 'member',
  // Shared links (design/92): sharing outward is the household's, never a
  // guest's; the handler checks the file and who made each link.
  'GET /api/public-links': 'member',
  'POST /api/public-links': 'owner',
  'GET /api/shares': 'member',
  'POST /api/shares': 'member',
  'POST /api/shares/change': 'member',
  'POST /api/shares/revoke': 'member',
  '/api/shares/scan': 'member',
  // Publications (design/92): the household publishes; keys for programs paid
  // by their owner are the owner's (checked again in the handler).
  'POST /api/publications/preview': 'member',
  '/api/publications/price': 'member',
  '/api/publications/keys': 'owner',
  '/api/conversation/start-loose': 'member',
  '/api/conversation/folder-info': 'member',
  '/api/conversation/project': 'member',
  '/api/fork-edit': 'member',
  '/api/node/aggregate': 'member',
  '/api/node/both': 'member',
  '/api/transcript/raw': 'member',
  '/api/transcript/edit': 'member',
  '/api/diff-event': 'member',
  '/api/export': 'member',
  '/api/distill-stream': 'member',
  '/api/distill/save': 'member',
  '/api/records/*': 'member',
  // Public paper records for citation cards: nothing private goes out.
  'GET /api/papers': 'guest',
  // The reading list (design/111): each person's own library, never a
  // guest's (it is kept outside their walls). The handler reaches only the
  // requester's library; linking a browser makes it the requester's.
  '/api/reading': 'member',
  '/api/reading/*': 'member',
  // Meetings & voice clusters (design/117): each person's own private library.
  '/api/meetings': 'member',
  '/api/meetings/*': 'member',
  // Signals & Autonomous Persistent Systems (design/118): each person's own private store.
  '/api/signals': 'member',
  '/api/signals/*': 'member',
  '/api/systems': 'member',
  '/api/systems/*': 'member',
  // Official Company Connectors, Two-Lane Team Signals & Safe Team Automations (design/126).
  // Never guests; members see filtered team signals & masked connectors; admins configure connectors.
  '/api/team-signals': 'member',
  '/api/team-signals/*': 'member',
  'GET /api/team-connectors': 'member',
  'POST /api/team-connectors': 'owner',
  'PUT /api/team-connectors': 'owner',
  'DELETE /api/team-connectors': 'owner',
  '/api/team-connectors/*': 'owner',
  '/api/team-systems': 'member',
  '/api/team-systems/*': 'member',
  '/api/notes': 'member',
  '/api/notefile': 'member',
  '/api/evidence': 'member',
  '/api/evidence/start': 'member',
  '/api/rescan': 'member',

  // ---- projects ----
  '/api/project': 'guest',
  '/api/project/people': 'guest',
  '/api/project/start': 'guest',
  '/api/project-folds': 'guest',
  '/api/project-id': 'guest',
  '/api/projects/memory-index': 'member',
  '/api/projects/stats': 'member',
  '/api/project/diffs': 'member',
  '/api/project/file-history': 'member',
  '/api/project/file-history/commit': 'member',
  '/api/project/docs': 'member',
  '/api/project/memory': 'member',
  '/api/project/memory/file': 'member',
  '/api/project/memory/regenerate': 'member',
  '/api/memory/leaf': 'member',
  '/api/memory/backfill': 'member',
  '/api/project/setup': 'member',
  '/api/project/purpose': 'member',
  'POST /api/project/trust': 'member', // Pi's /trust for a conversation's folder
  '/api/project/create': 'member',
  '/api/project/unregister': 'member',
  '/api/project/undo-setup': 'member',
  '/api/project/context': 'member',
  '/api/project/fold': 'member',
  '/api/project/unfold': 'member',
  '/api/project/fold-dismiss': 'member',
  '/api/project/title': 'member',
  '/api/project/retitle': 'member',
  '/api/area': 'member',
  '/api/area/folders': 'member',
  '/api/area/create': 'member',
  '/api/area/update': 'member',
  '/api/area/remove': 'member',
  '/api/area/suggestions': 'member',
  '/api/area/suggestions/dismiss': 'member',
  '/api/repo/worktrees': 'member',
  '/api/repo/worktrees/create': 'member',
  '/api/repo/worktrees/remove': 'member',
  '/api/repo/worktrees/prune': 'member',
  '/api/repo/settings': 'member',
  // Standardized Cloud Project Environments (design/121): members list/launch
  // environments for projects they can access; project owners/admins manage
  // project secrets and privileged build approvals (checked in the handler).
  '/api/project-envs': 'member',
  '/api/project-envs/*': 'member',
  '/api/epics': 'member',
  '/api/epic': 'member',
  '/api/epic/evidence': 'member',
  '/api/epic/build': 'member',
  '/api/epic/title': 'member',
  '/api/epic/retitle': 'member',
  '/api/epic/memory/file': 'member',
  '/api/epic/memory/regenerate': 'member',
  '/api/here': 'member',
  '/api/fs/dirs': 'member',
  '/api/fs/folders': 'member',

  // ---- files: paths checked in the handler (assertPathAccess) ----
  '/api/path/info': 'guest',
  '/api/path/read': 'guest',
  '/api/path/exists': 'guest',
  '/api/path/action': 'guest',
  '/api/path/content': 'guest',
  '/api/conversation/file-content': 'guest',
  '/api/file/preview': 'guest',
  '/api/file/media': 'guest',
  '/api/file/read': 'guest',
  '/api/file/save': 'guest',
  '/api/ink/live': 'guest', // read / edit checked on the note, again for each edit
  '/api/files/browse': 'guest',
  '/api/files/activity': 'guest',
  '/api/files/op': 'guest', // rename, duplicate, delete, restore: act on the path
  '/api/files/deleted': 'guest',
  '/api/doc/save': 'guest',
  '/api/doc/commit': 'guest',
  'POST /api/vouch': 'guest',
  '/api/exec': 'guest', // runs behind the guest's walls
  '/api/doc/complete': 'guest',
  '/api/doc/plots': 'guest',
  '/api/doc/outputs': 'guest',
  '/api/doc/follow': 'guest',
  '/api/files/stats': 'member',
  '/api/files/timeline': 'member',
  '/api/files/touched': 'member',
  '/api/files/ask-target': 'member',
  '/api/files/ask-preview': 'member',
  '/api/files/ask': 'member',
  '/api/files/entry': 'member',
  '/api/files/ridge': 'member',
  '/api/files/project': 'member',
  '/api/files/readme': 'member',
  '/api/file/history-scope': 'member',
  '/api/file/blame': 'member',
  '/api/file/line-info': 'member',
  '/api/file-history/points': 'member',
  '/api/file-history/snapshot': 'member',
  '/api/file-history/changes': 'member',
  '/api/file-feedback': 'member',
  '/api/git/repos': 'member',
  '/api/git/file-history': 'member',
  '/api/git/file-history/commit': 'member',
  '/api/git/file-history/interval': 'member',
  '/api/git/file-feedback': 'member',
  '/api/doc/create': 'member',
  'POST /api/ink/drawing': 'member', // inkPeer checks project, account and actual file permissions
  'POST /api/ink/read': 'member', // inkPeer checks project, account and actual file permissions
  '/api/ink/new': 'member', // design/98; the handler checks the project
  '/api/notes/new': 'member', // design/103; the handler checks the project
  '/api/notes/convert': 'member', // design/103; the handler checks the path
  '/api/doc/asset': 'member',
  '/api/vouch/status': 'member',
  '/api/vouch/all': 'member',
  'GET /api/made': { level: 'member', conversation: 'key', right: 'see' }, // design/82
  'POST /api/conversation/changes': 'guest', // design/88; the handler checks the conversation in the body
  'GET /api/conversation/change': see('id'),
  'GET /api/conversation/change-blob': see('id'),
  '/api/reviews': 'member',
  '/api/reviews/*': 'member',
  '/api/snippets': 'member',
  '/api/snippets/used': 'member',
  '/api/ai-feedback': 'member',

  // ---- notebooks (rat): not yet behind the guest's walls ----
  '/api/doc/run-cell': 'member',
  '/api/doc/run-input': 'member',
  '/api/doc/cancel-run': 'member',
  '/api/doc/doctor': 'member',
  '/api/doc/setup-guide': 'member',
  '/api/doc/kernel': 'member',
  '/api/doc/variables': 'member',
  '/api/doc/inspect': 'member',
  '/api/doc/inspect/media': 'member',
  '/api/doc/ai': 'member',
  '/api/doc/ai-accept': 'member',
  '/api/doc/plot': 'member',
  '/api/doc/display': 'member', // reads rat's plot folder, shared by everyone on the machine, as /api/doc/plot
  '/api/doc/ensure': 'member',
  '/api/doc/notebook-from-answer': 'member',
  '/api/doc/notebooks': 'member',
  '/api/doc/play-prerequisites': 'member',

  // ---- agents running on this machine ----
  '/api/agents/active': 'member',
  '/api/agents/kill': 'member',
  '/api/agents/recovery': 'member',
  '/api/delegations': 'member',
  '/api/delegations/detail': 'member',
  '/api/delegations/control': 'member',
  '/api/delegations/resume': 'member',
  'GET /api/usage': 'member',
  '/api/usage/billing': 'owner',

  // ---- AI programs (design/74): this account's FunctAI call log. It holds
  // what people typed into programs, like the transcripts: the household's,
  // never a guest's or a walled person's. Rating writes to the log.
  'GET /api/programs': 'member',
  'GET /api/programs/program': 'member',
  'GET /api/programs/runs': 'member',
  'GET /api/programs/run': 'member',
  'GET /api/programs/compare': 'member',
  'GET /api/programs/rated': 'member',
  'POST /api/programs/sample': 'member',
  'POST /api/programs/rate': 'member',
  'POST /api/programs/live': 'member', // follow the calls running now: 'program-live' events below
  // Making programs and their endpoints (design/75). A program lives in its
  // project's folder: the handlers also check the right to act on it. The
  // endpoint itself (/programs/<name>) is outside /api: a key opens that one
  // program, a signed-in person needs 'member' (server.js checks both).
  // Hotkeys (design/93): a person's own hotkeys and computers; never a
  // guest's (a hotkey runs on the owner's model outside their walls). The
  // computer's own routes (/api/hotkeys/pair, /api/hotkeys/device…) take
  // its credential before sign-in: BEFORE_SIGN_IN below.
  'GET /api/hotkeys': 'member',
  'PUT /api/hotkeys': 'member',
  'POST /api/hotkeys/starter': 'member',
  'PUT /api/hotkeys/frog': 'member',
  'GET /api/hotkeys/code': 'member',
  'POST /api/hotkeys/approve': 'member',
  'POST /api/hotkeys/computers/forget': 'member',
  'POST /api/programs/draft': 'member',
  'POST /api/programs/create': 'member',
  'GET /api/programs/made': 'member',
  'PUT /api/programs/made': 'member',
  'POST /api/programs/try': 'member',
  'POST /api/programs/test': 'member',
  'POST /api/programs/publish': 'member',
  'POST /api/programs/rollback': 'member',
  'POST /api/programs/unpublish': 'member',
  'POST /api/programs/keys': 'member',
  'POST /api/programs/keys/revoke': 'member',
  'PUT /api/programs/recording': 'owner', // what agents' processes record: a machine setting

  // ---- voice and speech: this machine's speaker and microphone ----
  '/api/voice/state': 'member',
  '/api/voice/pause': 'member',
  '/api/voice/preview': 'member',
  '/api/voice/mute': 'member',
  '/api/voice/status': 'member',
  '/api/voice/key': 'owner',
  '/api/voice/decide': 'member',
  '/api/voice/delegate': 'member',
  '/api/voice/history': 'member',
  '/api/voice/note': 'member',
  '/api/voice/history/clear': 'member',
  '/api/voice/outcome': 'member',
  '/api/voice/engine': 'member',
  '/api/voice/print': 'member',
  '/api/voice/print/claim': 'member',
  '/api/speech/transcribe': 'member',
  '/api/tts': 'member',
  '/api/tts/audio': 'member',

  // ---- people, invites, doors, machines, sync ----
  '/api/access': 'guest', // see / own checked in the handler
  '/api/invites': 'owner',
  '/api/invites/revoke': 'owner',
  // Chattering Anywhere (design/85): anyone signed in pairs their own phone
  // and removes it; the handlers keep each person to their own phones.
  // How this computer is reached is the owner's.
  'GET /api/anywhere': 'guest',
  'GET /api/anywhere/pairing': 'guest',
  'POST /api/anywhere/pair': 'guest',
  'POST /api/anywhere/cancel': 'guest',
  'POST /api/anywhere/forget': 'guest',
  'POST /api/anywhere/settings': 'owner',
  // Links to other computers (design/90): a person links their own account
  // there; the handlers keep each person to their own links.
  'GET /api/anywhere/links/check': 'member',
  'POST /api/anywhere/links/add': 'member',
  'POST /api/anywhere/links/remove': 'member',
  '/api/doors': 'owner',
  '/api/doors/public': 'owner',
  '/api/doors/sign-ins': 'owner',
  '/api/machines/connect': 'owner',
  '/api/machines/probe': 'member',
  // Another install pairing with this one, holding our install token. A
  // registered machine's key signs handoffs, so registering one is the
  // power to sign in as anyone: the owner tier only.
  '/api/machines/register': 'owner',
  '/api/sync/feed': 'guest', // a paired install as the person it joined as; project checked
  '/api/sync/push': 'guest',
  '/api/sync/peers': 'owner',
  '/api/sync/peers/*': 'owner',
  '/api/sync/now': 'owner',
  '/api/sync/policy': 'owner',
  '/api/sync/join-remote': 'owner',

  // ---- the launcher ----
  '/api/app/android': 'guest', // a version number and a public download address
  '/api/app/status': 'owner',
  '/api/app/stop': 'owner',
  // Restart to use the code on disk (design/107): the machine's owner tier.
  '/api/app/update': 'owner',
  '/api/app/restart': 'owner',
  '/api/sso/check': 'owner',

  // ---- sockets (the upgrade handler passes through the same gate) ----
  '/api/collab/*': 'guest', // see / act checked per document on join
  '/api/voice/listen': 'member',
  '/api/speech/stream': 'member',
};

// Answered before sign-in, each with its own proof (an invite, a device
// link, a capability in the path) or a minimal load-balancer readiness probe.
// Listed so that the completeness test knows someone looked at them; the gate
// never sees them.
const BEFORE_SIGN_IN = ['/ready', '/api/sync/join', '/api/file/preview-assets/*',
  // A computer's hotkey helper (design/93): asking for a code, then its own credential.
  '/api/hotkeys/pair', '/api/hotkeys/pair/poll', '/api/hotkeys/device', '/api/hotkeys/device/*', '/api/hotkeys/device/status', '/api/hotkeys/device/run',
  '/api/hotkeys/device/ask', '/api/hotkeys/device/rate', '/api/hotkeys/device/frog', '/api/hotkeys/device/notifications', '/api/hotkeys/device/open',
  '/api/hotkeys/device/meetings/*',
  '/api/hotkeys/device/signals/*',
  // The browser extension (design/111, design/118): asking for a code, then its own credential.
  '/api/browser/pair', '/api/browser/pair/poll', '/api/browser/device', '/api/browser/device/*',
  '/api/browser/device/save', '/api/browser/device/upload', '/api/browser/device/update',
  '/api/browser/device/signals/*',
  // Authenticated per-system incoming webhooks (design/118): each carries its own chwh_… bearer/path token.
  '/api/webhooks/system/*',
  // Cryptographically signed company webhooks (design/126): HMAC-SHA256 + replay guard verified BEFORE trusting payload.
  '/api/webhooks/slack', '/api/webhooks/slack/*',
  '/api/webhooks/github', '/api/webhooks/github/*',
  '/api/webhooks/linear', '/api/webhooks/linear/*',
  // Networked Remote Hands Bridge (design/122): node pairing & outbound WS authenticated by chn_… bearer token.
  '/api/v2/remote-hands/pair', '/api/v2/remote-hands/pair/poll', '/api/v2/remote-hands/ws'];

function normalizeEntry(raw) {
  const e = typeof raw === 'string' ? { level: raw } : { ...raw };
  if (!LEVELS.includes(e.level)) throw new Error('bad policy level: ' + e.level);
  return e;
}
const TABLE = new Map(Object.entries(ROUTES).map(([k, v]) => [k, normalizeEntry(v)]));

// Canonicalize an API pathname before policy lookup so duplicate slashes
// (`/api/v2//remote-nodes`), percent-encoded route characters (`/api/v2/%72emote-nodes`),
// trailing slashes (`/api/v2/remote-nodes/`), backslashes, or dot-segments
// (`/api/v2/%2e%2e/team/audit`) can NEVER bypass a stricter route rule or fall
// through to a broader wildcard like `/api/v2/*`.
// Encoded slashes (`%2f`) are preserved only inside known single-segment key
// prefixes (`/api/collab/...`), never in routing segments.
function normalizePolicyPath(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/')) {
    return { ok: false, reason: 'missing-leading-slash' };
  }
  if (/[\x00-\x1f\x7f\\]/.test(rawPathname) || /%(?:00|5c)/i.test(rawPathname)) {
    return { ok: false, reason: 'forbidden-char' };
  }
  if (rawPathname.includes('//')) {
    return { ok: false, reason: 'duplicate-slash' };
  }
  const trimmed = rawPathname.length > 1 && rawPathname.endsWith('/')
    ? rawPathname.slice(0, -1)
    : rawPathname;
  const rawSegs = trimmed.split('/').slice(1);
  const outSegs = [];
  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i];
    if (!seg) return { ok: false, reason: 'empty-segment' };
    const allowEncodedSlash = (i === 2 && outSegs[0] === 'api' && outSegs[1] === 'collab');
    if (/%2f/i.test(seg) && !allowEncodedSlash) {
      return { ok: false, reason: 'encoded-slash' };
    }
    let decoded;
    try {
      // For /api/collab/<encoded-key>, keep %2F literal so it stays one segment,
      // while validating that the fully-decoded form contains no dot traversal.
      const fullDecoded = decodeURIComponent(seg);
      if (fullDecoded.includes('\0') || fullDecoded.includes('\\')) {
        return { ok: false, reason: 'forbidden-decoded-char' };
      }
      if (fullDecoded === '.' || fullDecoded === '..') {
        return { ok: false, reason: 'traversal-segment' };
      }
      if (allowEncodedSlash) {
        if (/(?:^|\/)\.\.?(?:\/|$)/.test(fullDecoded)) {
          return { ok: false, reason: 'traversal-segment' };
        }
        decoded = seg;
      } else {
        if (fullDecoded.includes('/')) return { ok: false, reason: 'decoded-slash' };
        decoded = fullDecoded;
      }
    } catch {
      return { ok: false, reason: 'bad-percent-encoding' };
    }
    outSegs.push(decoded);
  }
  return { ok: true, pathname: '/' + outSegs.join('/') };
}

// The entry for one request, or null when nobody classified the route.
function routeEntry(method, pathname) {
  const norm = normalizePolicyPath(pathname);
  if (!norm.ok) return null;
  const clean = norm.pathname;
  const m = String(method || 'GET').toUpperCase();
  const tries = [m + ' ' + clean, clean];
  for (const k of tries) if (TABLE.has(k)) return TABLE.get(k);
  // Prefix entries: the longest '/*' key that covers the path.
  let best = null, bestLen = -1;
  for (const [k, e] of TABLE) {
    const sp = k.indexOf(' ');
    const km = sp > 0 ? k.slice(0, sp) : null;
    const kp = sp > 0 ? k.slice(sp + 1) : k;
    if (!kp.endsWith('/*') || (km && km !== m)) continue;
    const base = kp.slice(0, -1);
    if (clean.startsWith(base) && base.length > bestLen) { best = e; bestLen = base.length; }
  }
  return best;
}

// ---- people on their own computer accounts (design/105) ----
// What this server does for such a person on the file system must happen
// as them: reading a path they name with this server's rights would let a
// symlink of theirs aim it at anything this server may read. So a route
// below the owner tier answers them only when it is listed here, as one of:
//   'index'  works from the conversation index, this server's own records
//            or settings, never a path the person names;
//   'theirs' what it touches, it touches through their account (their
//            walls launch it, or their host process does the I/O).
// Anything else answers 403 for them until it is made 'theirs'; the test
// in test/policy.test.js keeps every route decided.
const ACCOUNT_ROUTES = {
  '/api/events': 'index', 'GET /api/settings': 'index', 'GET /api/users': 'index', 'POST /api/users/*': 'index', '/api/users/avatar': 'index',
  '/api/presence': 'index', '/api/push': 'index', '/api/push/*': 'index', '/api/themes': 'index', '/api/themes.css': 'index',
  '/api/models': 'index', '/api/models/last': 'index', 'GET /api/modes': 'index', '/api/jobs': 'index',
  // Their plans are read by their own process (person-ops.js plan.read); what a run of theirs saw is kept by the hub.
  'GET /api/plan-limits': 'theirs', 'GET /api/plan-limits/history': 'index', 'POST /api/plan-limits/observe': 'index',
  'GET /api/agent-read': 'index', 'POST /api/agent-read': 'index', 'POST /api/agent-read/group-name': 'index',
  'GET /api/watches': 'index',
  'GET /api/recent-files': 'index', 'GET /api/open-files': 'index', 'POST /api/open-files': 'index', 'POST /api/recent-files': 'index',
  '/api/sessions': 'index', '/api/session': 'index', '/api/session/parts': 'index', '/api/tree': 'index', '/api/search': 'index',
  '/api/search/semantic': 'index', '/api/search/semantic-status': 'index', '/api/related': 'index', '/api/note': 'index',
  '/api/conversation/context': 'index', '/api/conversation/draft-defaults': 'index', '/api/conversation/title': 'index',
  '/api/conversation/retitle': 'index', '/api/conversation/models': 'index', '/api/conversation/reading': 'index', 'POST /api/steps/plain': 'index',
  '/api/run/abort': 'index', '/api/run/ask-again': 'index', '/api/run/ui-input': 'index', '/api/run/ui-response': 'index', '/api/distill/start': 'index',
  '/api/records/*': 'index', 'GET /api/papers': 'index',
  // Their reading list is in their home, read and written by their host.
  '/api/reading': 'theirs', '/api/reading/*': 'theirs', '/api/access': 'index', 'GET /api/usage': 'index',
  // Their meetings & voice clusters are in their home, read and written by their host.
  '/api/meetings': 'theirs', '/api/meetings/*': 'theirs',
  // Their Signals & Autonomous Persistent Systems live in their home, run strictly as them (design/118).
  '/api/signals': 'theirs', '/api/signals/*': 'theirs',
  '/api/systems': 'theirs', '/api/systems/*': 'theirs',
  // Shared Team Signals, Official Company Connectors & Team Automations (design/126): Hub-owned store only.
  '/api/team-signals': 'index', '/api/team-signals/*': 'index',
  'GET /api/team-connectors': 'index',
  '/api/team-systems': 'index', '/api/team-systems/*': 'index',
  '/api/project': 'index', '/api/project/people': 'index', '/api/project-folds': 'index', '/api/projects/stats': 'index',
  '/api/projects/memory-index': 'index', '/api/project/memory': 'index', '/api/epics': 'index', '/api/epic': 'index',
  'GET /api/hotkeys': 'index', 'PUT /api/hotkeys': 'index', 'POST /api/hotkeys/starter': 'index', 'GET /api/hotkeys/code': 'index',
  'POST /api/hotkeys/approve': 'index', 'POST /api/hotkeys/computers/forget': 'index',
  '/api/speech/transcribe': 'index', '/api/speech/stream': 'index', '/api/tts': 'index', '/api/tts/audio': 'index',
  'GET /api/ai-services': 'index',
  '/api/team': 'index',
  '/api/team/*': 'index',
  'GET /api/team/mobile-qr': 'index',
  'GET /api/ai-gateway/my-standing': 'index',
  '/api/tool-credentials': 'index',
  '/api/tool-credentials/*': 'index',
  // Hosted app.rockfrog.ai Mode (design/134): hub-owned per-user isolated dirs only.
  '/api/hosted/ai-accounts': 'index',
  '/api/hosted/ai-accounts/*': 'index',
  'GET /api/hosted/export': 'index',
  'GET /api/anywhere': 'index', 'GET /api/anywhere/pairing': 'index', 'POST /api/anywhere/pair': 'index', 'POST /api/anywhere/cancel': 'index',
  'POST /api/anywhere/forget': 'index', 'GET /api/anywhere/links/check': 'index', 'POST /api/anywhere/links/add': 'index', 'POST /api/anywhere/links/remove': 'index',
  '/api/app/android': 'index', '/api/sync/feed': 'index', '/api/sync/push': 'index',
  // Runs: their walls launch the agent, its file is in their folder, and a
  // conversation stored in another account's folder is forked, never driven.
  '/api/node/send': 'theirs', '/api/node/regenerate': 'theirs', '/api/node/merge': 'theirs',
  '/api/node/commands': 'theirs', 'POST /api/node/compose': 'theirs', '/api/conversation/thinking': 'theirs', '/api/conversation/compact': 'theirs',
  '/api/conversation/agent-mode': 'theirs', '/api/conversation/start-loose': 'theirs', '/api/project/start': 'theirs',
  '/api/exec': 'theirs', '/api/live-terminal/*': 'theirs', '/api/fork': 'theirs', '/api/fork-edit': 'theirs',
  // Every agent's own program, as them (design/108): their Claude Code,
  // Codex, Antigravity and Muse Code, their sign-ins, their folders; a
  // conversation moving to another agent is written into their folder by
  // their host (another account's is continued as their own copy).
  '/api/conversation/handoff': 'theirs', 'GET /api/codex/menus': 'theirs', 'POST /api/codex/release': 'theirs', 'GET /api/agy/menus': 'theirs',
  // Their own Claude subscriptions: folders in their home, made and read by
  // their host, signed in by their own Claude Code (claude-accounts.js).
  '/api/claude-accounts': 'theirs', '/api/claude-accounts/*': 'theirs', '/api/conversation/claude-account': 'theirs',
  // Their own sign-ins with Antigravity and Muse Code (design/114): read,
  // signed in and out by their host, as them (person-ops 'guest.*').
  '/api/agent-accounts': 'theirs', '/api/agent-accounts/*': 'theirs',
  // One-off model calls as them (their own Pi, their models): the editor's
  // AI commands; a notebook from an answer, written by their host.
  '/api/doc/ai': 'theirs', '/api/doc/ai-accept': 'theirs', '/api/doc/notebook-from-answer': 'theirs',
  // Change reviews, kept beside their saved file history by their own
  // process; a person reviews what their account ran.
  '/api/reviews': 'theirs', '/api/reviews/*': 'theirs',
  // Shared links and publications: a shared document is read and written as
  // the person who shared it (and its shared editing as whoever types); a
  // publication is copied from their disk as them; a shared conversation is
  // the index's.
  'GET /api/shares': 'theirs', 'POST /api/shares': 'theirs', 'POST /api/shares/change': 'theirs', 'POST /api/shares/revoke': 'theirs',
  '/api/shares/scan': 'index', 'POST /api/publications/preview': 'theirs', '/api/publications/price': 'index',
  '/api/collab/*': 'theirs', '/api/ink/live': 'theirs', 'POST /api/ink/drawing': 'theirs', 'POST /api/ink/read': 'theirs',
  // Delegated work: their workers' records are their own Pi's, read and
  // controlled by their process; a process is stopped only if it is theirs.
  '/api/delegations/detail': 'theirs', '/api/delegations/control': 'theirs', '/api/delegations/resume': 'theirs', '/api/agents/kill': 'theirs',
  // Vouching and file feedback: the file read as them; the feedback goes to
  // their conversation as a message (no terminal on this computer's screen).
  'POST /api/vouch': 'theirs', '/api/vouch/status': 'theirs', '/api/file-feedback': 'theirs',
  // AI programs: their own calls of the log; programs they make are kept by
  // Chattering and answer with their models.
  'GET /api/programs': 'index', 'GET /api/programs/program': 'index', 'GET /api/programs/runs': 'index', 'GET /api/programs/run': 'index',
  'GET /api/programs/compare': 'index', 'GET /api/programs/rated': 'index', 'POST /api/programs/sample': 'index', 'POST /api/programs/rate': 'index',
  'POST /api/programs/live': 'index', 'POST /api/programs/draft': 'theirs', 'POST /api/programs/create': 'theirs', 'GET /api/programs/made': 'index',
  'PUT /api/programs/made': 'theirs', 'POST /api/programs/try': 'theirs', 'POST /api/programs/test': 'theirs', 'POST /api/programs/publish': 'index',
  'POST /api/programs/rollback': 'index', 'POST /api/programs/unpublish': 'index', 'POST /api/programs/keys': 'index', 'POST /api/programs/keys/revoke': 'index',
  // Pi's /trust: saved in their own Pi folder, by their process.
  'POST /api/project/trust': 'theirs',
  // The frog's settings and the machine switcher's question: records only.
  'PUT /api/hotkeys/frog': 'index', '/api/machines/probe': 'index',
  // Changing a stored conversation (an edited message, where it continues,
  // parallel answers kept together): written by the file helper of the
  // account that keeps it (server.js conversationFile); reading one
  // message's saved text is reading the conversation.
  '/api/transcript/edit': 'theirs', '/api/branch': 'theirs', '/api/node/both': 'theirs', '/api/transcript/raw': 'index',
  // Files, read and written by their host process as them (account-files.js).
  '/api/path/info': 'theirs', '/api/path/read': 'theirs', '/api/path/exists': 'theirs', '/api/path/content': 'theirs',
  '/api/conversation/file-content': 'theirs', '/api/file/media': 'theirs', '/api/file/read': 'theirs', '/api/file/save': 'theirs', '/api/fs/dirs': 'theirs',
  '/api/files/browse': 'theirs', '/api/files/activity': 'index',
  'POST /api/project/share': 'theirs',
  '/api/conversation/folder-info': 'theirs',
  // Artifacts (design/67): the files are read as them, and their versions
  // come from their own file history (server.js viewerIo); the preview
  // address reads as the person its capability names. A widget is the
  // conversation's own text.
  '/api/artifacts/config': 'index', '/api/artifacts/widget': 'index',
  '/api/artifacts/resolve': 'theirs', '/api/artifacts/blob': 'theirs', '/api/artifacts/declare': 'theirs', 'POST /api/artifacts/browser-link': 'theirs',
  'GET /api/artifacts/gallery': 'theirs', 'GET /api/artifacts/search': 'theirs', '/api/artifacts/thumb': 'theirs',
  'POST /api/artifacts/thumb/request': 'theirs', 'POST /api/artifacts/thumb/custom': 'theirs',
  'POST /api/artifacts/meta': 'theirs', 'POST /api/artifacts/promote': 'theirs',
  // A conversation's pictures and recorded edits are read from the
  // conversation as kept (server.js readTranscriptText: a file of theirs,
  // never a link). What its steps changed, the file as it is now and the
  // system prompt their agent saw come from their file history, their disk
  // and their Pi folder, read as them.
  '/api/conversation/media': 'index', '/api/conversation/diffs': 'index',
  '/api/conversation/file-event': 'theirs', '/api/conversation/sysprompt': 'theirs',
  '/api/files/complete': 'theirs', '/api/files/project': 'theirs',
  // Git and project history (design/106): git runs as the repository's
  // owner, files are read as the requester, the repository must be one this
  // app indexed; who may see a project is the app's decision.
  '/api/git/repos': 'theirs', '/api/git/file-history': 'theirs', '/api/git/file-history/commit': 'theirs', '/api/git/file-history/interval': 'theirs',
  '/api/git/file-feedback': 'theirs', '/api/project/file-history': 'theirs', '/api/project/file-history/commit': 'theirs', '/api/project/docs': 'theirs',
  '/api/files/touched': 'theirs', '/api/file/history-scope': 'theirs', '/api/file/blame': 'theirs', '/api/file/line-info': 'theirs',
  '/api/doc/commit': 'theirs', '/api/doc/asset': 'theirs',
  // Notebooks (rat): their own rat runs their kernels, as them; plots,
  // displays and the files a run keeps are read and written by their host.
  '/api/doc/run-cell': 'theirs', '/api/doc/run-input': 'theirs', '/api/doc/cancel-run': 'theirs', '/api/doc/doctor': 'theirs',
  '/api/doc/setup-guide': 'theirs', '/api/doc/kernel': 'theirs', '/api/doc/variables': 'theirs', '/api/doc/inspect': 'theirs', '/api/doc/inspect/media': 'theirs', '/api/doc/plot': 'theirs',
  '/api/doc/display': 'theirs', '/api/doc/ensure': 'theirs', '/api/doc/notebooks': 'theirs', '/api/doc/play-prerequisites': 'theirs',
  '/api/doc/complete': 'theirs', '/api/doc/plots': 'theirs', '/api/doc/outputs': 'theirs', '/api/doc/follow': 'theirs',
  // Projects and their folders: made, listed and undone as the requester
  // (the folder's owner for undo), in their home; the pickers search it.
  '/api/project/create': 'theirs', '/api/project/undo-setup': 'theirs', '/api/area/folders': 'theirs', '/api/area/create': 'theirs',
  '/api/area/update': 'index', '/api/area/suggestions': 'theirs', '/api/area/suggestions/dismiss': 'index',
  '/api/repo/worktrees': 'theirs', '/api/repo/worktrees/create': 'theirs', '/api/repo/worktrees/remove': 'theirs', '/api/repo/worktrees/prune': 'theirs', '/api/repo/settings': 'index',
  '/api/project-envs': 'theirs', '/api/project-envs/*': 'theirs',
  '/api/fs/folders': 'theirs', '/api/files/readme': 'theirs',
  // The Files view's "ask about this file" and its event links: the run
  // starts as the requester (principalFor); the rest is the index and ledger.
  '/api/files/ask-target': 'theirs', '/api/files/ask-preview': 'theirs', '/api/files/ask': 'theirs', '/api/files/entry': 'index',
  // Documents and notes: written by their host, as them.
  '/api/files/op': 'theirs', '/api/file/preview': 'theirs', '/api/doc/save': 'theirs', '/api/doc/create': 'theirs', '/api/ink/new': 'theirs', '/api/notes/new': 'theirs', '/api/notes/convert': 'theirs', '/api/snippets': 'theirs', '/api/snippets/used': 'index',
  // This server's own records: the index, the notes tree, the file ledger,
  // the memory documents, feedback logs; no path of theirs is opened.
  '/api/here': 'index', '/api/notes': 'index', '/api/notefile': 'index', '/api/rescan': 'index', '/api/diff-event': 'index',
  '/api/ai-feedback': 'index', '/api/files/timeline': 'index', '/api/project-id': 'index', '/api/project/purpose': 'index',
  'POST /api/conversation/changes': 'theirs', 'GET /api/conversation/change': 'theirs', 'GET /api/conversation/change-blob': 'theirs',
  // Chattering's own records (memory, notes, epics, the index, settings,
  // its saved history of file text): nothing here opens a path of theirs.
  '/api/project/context': 'index', '/api/project/diffs': 'index', '/api/project/memory/file': 'index', '/api/project/memory/regenerate': 'index',
  '/api/memory/leaf': 'index', '/api/memory/backfill': 'index', '/api/project/setup': 'index', '/api/project/unregister': 'index',
  '/api/project/fold': 'index', '/api/project/unfold': 'index', '/api/project/fold-dismiss': 'index', '/api/project/title': 'index', '/api/project/retitle': 'index',
  '/api/area': 'index', '/api/area/remove': 'index',
  '/api/epics': 'index', '/api/epic': 'index', '/api/epic/evidence': 'index', '/api/epic/build': 'index', '/api/epic/title': 'index', '/api/epic/retitle': 'index',
  '/api/epic/memory/file': 'index', '/api/epic/memory/regenerate': 'index', '/api/evidence': 'index', '/api/evidence/start': 'index',
  '/api/distill-stream': 'index', '/api/distill/save': 'index', '/api/export': 'index', '/api/compare': 'index', '/api/handoff': 'index',
  '/api/conversation/file-history': 'index', '/api/conversation/attached-context': 'index', '/api/conversation/context-preview': 'index', '/api/conversation/project': 'index',
  // The context finder: the index and the records, except file names,
  // listed by their own host (design/110); a summary is their model call.
  'POST /api/context/find': 'theirs', 'GET /api/context/source': 'index', 'POST /api/context/summary': 'index',
  '/api/node/aggregate': 'index', 'GET /api/public-links': 'index', 'PUT /api/codex/prefs': 'index', 'PUT /api/agy/prefs': 'index',
  'PUT /api/modes': 'index', 'POST /api/modes': 'index', '/api/modes/delete': 'index',
  '/api/files/deleted': 'theirs', '/api/files/stats': 'index', '/api/files/ridge': 'index',
  '/api/file-history/points': 'index', '/api/file-history/snapshot': 'index', '/api/file-history/changes': 'index',
 '/api/vouch/all': 'index', 'GET /api/made': 'index',
  '/api/agents/active': 'index', '/api/agents/recovery': 'index', '/api/delegations': 'index',
  '/api/voice/state': 'index', '/api/voice/pause': 'index', '/api/voice/preview': 'index', '/api/voice/mute': 'index', '/api/voice/status': 'index',
  // Chattering v2 unified chat engine: per-account Hands worker runs as them.
  '/api/v2/*': 'theirs', '/api/v2/ws': 'theirs',
  // Networked Remote Hands Bridge (design/122): Hub registry + outbound WS relay (never touches Hub paths).
  '/api/v2/remote-nodes': 'index', '/api/v2/remote-nodes/*': 'index',
  '/api/voice/decide': 'index', '/api/voice/delegate': 'index', '/api/voice/history': 'index', '/api/voice/note': 'index', '/api/voice/history/clear': 'index', '/api/voice/outcome': 'index', '/api/voice/engine': 'index', '/api/voice/print': 'index', '/api/voice/print/claim': 'index', '/api/voice/listen': 'index',
};
// Refused to people on their own account for good, with why: they act on
// the desktop of the computer this server runs on (its owner's screen: a
// terminal window there, a file opened there), not on anything of theirs.
// Their own program in Chattering (the live terminal) is how they type into
// an agent's program.
const ACCOUNT_DESKTOP = {
  '/api/conversation/send': 'This types into a terminal window on the screen of the computer Chattering runs on, which is not yours. Continue the conversation here, or in its own program in Chattering.',
  '/api/conversation/act': 'This acts on a terminal window on the screen of the computer Chattering runs on, which is not yours. Continue the conversation here, or in its own program in Chattering.',
  '/api/path/action': 'This opens the file on the screen of the computer Chattering runs on, which is not yours. Open it here in Chattering instead.',
};
const ACCOUNT_TABLE = new Map(Object.entries(ACCOUNT_ROUTES));
function accountRouteEntry(method, pathname) {
  const norm = normalizePolicyPath(pathname);
  if (!norm.ok) return null;
  const clean = norm.pathname;
  const m = String(method || 'GET').toUpperCase();
  for (const k of [m + ' ' + clean, clean]) if (ACCOUNT_TABLE.has(k)) return ACCOUNT_TABLE.get(k);
  let best = null, bestLen = -1;
  for (const [k, v] of ACCOUNT_TABLE) {
    const sp = k.indexOf(' ');
    const km = sp > 0 ? k.slice(0, sp) : null;
    const kp = sp > 0 ? k.slice(sp + 1) : k;
    if (!kp.endsWith('/*') || (km && km !== m)) continue;
    const base = kp.slice(0, -1);
    if (clean.startsWith(base) && base.length > bestLen) { best = v; bestLen = base.length; }
  }
  return best;
}
// The person runs as an account of their own (the server marks the
// request's copy of the person, like `walled`).
const onOwnAccount = identity => !!(identity && identity.user && identity.user.ownAccount);

const isOwnerTier = identity => !!identity && OWNER_TIERS.includes(identity.tier);
// A guest, or a walled member (per-person isolation, design/72): the same walls.
const isGuest = identity => !!identity && !!identity.user && (identity.user.scope === 'guest' || identity.user.walled === true);

// May this person reach a route at `level`?
function levelAllows(identity, level) {
  if (!identity || !identity.user) return false;
  if (isOwnerTier(identity)) return true;
  if (level === 'owner') return false;
  if (level === 'member') return !isGuest(identity);
  return level === 'guest';
}

// The gate: { ok, entry, status, error }. `canSeeConversation(key, right)`
// answers for the conversation named in the query, when the entry declares one.
// When `unprivilegedHub` is true (design/106, design/120), the hub owns no
// person's files and has no user desktop session: even the owner/admin tier
// is refused desktop-only routes and any non-admin route not yet in
// ACCOUNT_ROUTES (fail closed). Admin-tier hub routes (level === 'owner')
// remain reachable by administrators.
function checkRoute(identity, method, pathname, searchParams, canSeeConversation, { unprivilegedHub = false } = {}) {
  const norm = normalizePolicyPath(pathname);
  if (!norm.ok) {
    return { ok: false, entry: { level: 'owner', malformed: true }, status: 400, error: 'Malformed request path.' };
  }
  const clean = norm.pathname;
  const entry = routeEntry(method, clean) || { level: 'owner', unlisted: true };
  if (!levelAllows(identity, entry.level)) {
    return { ok: false, entry, status: 403, error: entry.level === 'owner' ? 'Only the owner of this machine can do this.' : 'This is not available to guests.' };
  }
  if (unprivilegedHub && ACCOUNT_DESKTOP[clean]) {
    return { ok: false, entry, status: 403, error: ACCOUNT_DESKTOP[clean] };
  }
  if (unprivilegedHub && entry.level !== 'owner' && !accountRouteEntry(method, clean)) {
    return { ok: false, entry, status: 403, error: 'This route is not available under an unprivileged hub because it has not been converted to act through a person\u2019s OS account.' };
  }
  // Below the owner tier, a person on their own account reaches only the
  // routes that act for them as them (ACCOUNT_ROUTES).
  if (onOwnAccount(identity) && !isOwnerTier(identity) && !accountRouteEntry(method, clean)) {
    const desk = ACCOUNT_DESKTOP[clean];
    return { ok: false, entry, status: 403, error: desk || 'This is not available yet when you run as your own computer account: it would touch files with this server\u2019s rights instead of yours.' };
  }
  if (entry.conversation && !isOwnerTier(identity)) {
    const key = searchParams && searchParams.get(entry.conversation);
    if (key && !canSeeConversation(key, entry.right || 'see')) return { ok: false, entry, status: 403, error: 'This is not shared with you.' };
  }
  return { ok: true, entry };
}

// ---- the live event stream ----
// eventView(ev, can) → the event as this person may receive it, a
// narrowed copy, or null. `can` answers for one person:
//   { all, member, key(k), project(name), path(abs) }
// Every event type is listed; an unknown one reaches the owner tier only.
const keyed = ev => can => can.key(ev.key);
const EVENTS = {
  update: keyed, 'run-event': keyed, 'editor-text': keyed, 'fanout-retained': keyed,
  // Quiet work the person should look at (design/29): the conversation's reader.
  attention: keyed,
  'fanout-settled': keyed, compaction: keyed, 'conversation-project': keyed, reading: keyed,
  // Work steps in plain words as they are written: the conversation's readers.
  'plain-steps': keyed,
  // An agent's own program, live (design/91): its state, for those who see
  // the conversation.
  'live-terminal': keyed,
  'live-terminal-restart': keyed, // its program restarts once idle (the strip's restart)
  'agent-live': keyed, // an agent's own program at work, step by step (design/115)
  'agent-mode': keyed,
  // Claude subscriptions (claude-accounts.js): the owner's reach the owner
  // tier; a person's are sent to their screens only (broadcastToPerson,
  // marked `person`).
  'claude-account': ev => can => !!ev.person && can.key(ev.key),
  'claude-accounts': ev => () => !!ev.person,
  // This install's code against its disk (design/107): restarting is the owner tier's.
  'app-update': () => () => false,
  'voice-nav': ev => can => can.member && can.key(ev.key),
  'project-title': ev => can => can.project(ev.project),
  'file-activity': ev => can => (ev.convKey ? can.key(ev.convKey) : true) && (ev.path ? can.path(ev.path) : can.project(ev.project)),
  vouch: ev => can => !ev.path || can.path(ev.path),
  'doc-commit-titled': ev => can => !ev.root || can.path(ev.root),
  job: ev => can => {
    const j = ev.job || {};
    if (j.key) return can.key(j.key);
    if (j.project) return can.project(j.project);
    return can.member; // machine-wide work (memory batches, model health)
  },
  'timeline-titles': ev => can => {
    const titles = (ev.titles || []).filter(t => t && can.key(t.key));
    return titles.length ? { ...ev, titles } : null;
  },
  agents: ev => can => ({ ...ev, keys: (ev.keys || []).filter(k => can.key(k)) }),
  'agent-read': ev => can => can.member && narrowKeyMaps(ev, can),
  'open-files': ev => can => can.member && { ...ev, files: (ev.files || []).filter(f => f && can.path(f.path)) },
  'recent-files': ev => can => {
    const d = ev.delta || {};
    const upsert = (d.upsert || []).filter(f => f && (f.key ? can.key(f.key) : true) && can.path(f.path));
    const remove = (d.remove || []).filter(f => f && can.path(f.path));
    return upsert.length || remove.length ? { ...ev, delta: { upsert, remove } } : null;
  },
  access: ev => can => {
    const o = String(ev.object || '');
    if (o.startsWith('conversation:')) return can.key(o.slice('conversation:'.length));
    if (o.startsWith('project:')) return can.project(o.slice('project:'.length));
    return can.member;
  },
  'collab-people': ev => can => {
    const m = /^(compose|draft|file):(.+)$/.exec(String(ev.name || ''));
    if (!m) return can.member;
    if (m[1] === 'compose') return can.key(m[2]);
    if (m[1] === 'file') return can.path(m[2]);
    return true; // a draft's box: only those who hold its random name join it
  },
  // No payload: the browser refetches through routes that filter.
  index: () => () => true,
  'project-folds': () => () => true,
  'project-sharing': ev => can => can.project(ev.project),
  users: () => () => true,
  // A phone paired, connected or removed: the settings page asks again.
  anywhere: () => () => true,
  // Remote Hands Bridge node status changed (design/122): ping only; /api/v2/remote-nodes filters per viewer.
  // Personal laptop events are delivered via broadcastToPerson to ownerUserId exclusively.
  'remote-nodes': () => can => can.member,
  // The public address changed state (design/92): a ping, the dialog refetches.
  'public-links': () => () => true,
  // Zero-DNS Team Relay status changed (design/129): owner/admin tier only.
  'team-relay': () => () => false,
  // The AI accounts changed (design/73): a ping, the browser refetches.
  'ai-accounts': () => () => true,
  // Safe one-click harness installer progress/completion (design/131): owner tier only.
  harnesses: () => () => false,
  // A reading list changed (design/111): sent to its person only
  // (broadcastToPerson), an item's id at most; the page refetches.
  'reading-list': () => () => true,
  // Meetings & voice clusters changed (design/117): sent to its person only.
  meetings: () => () => true,
  // Signals & Autonomous Systems changed (design/118): sent to its person only.
  signals: () => () => true,
  systems: () => () => true,
  // Shared Team Signals & Team Automations changed (design/126): ping-only metadata; API enforces full group/project filtering.
  'team-signals': ev => can => can.member && (!ev.project || can.project(ev.project)),
  'team-systems': ev => can => can.member && (!ev.project || can.project(ev.project)),
  // A plan's numbers changed (design/109): a ping; /api/plan-limits filters.
  'plan-limits': () => () => true,
  // A plan's limit reached or over: sent to the people of that plan only.
  'plan-notice': () => can => can.member,
  // Chattering's AI programs as they run (design/74): the household's, like
  // the Programs pages, and of each call only what the person may see of its
  // conversation, project, and file or repository.
  'program-live': ev => can => {
    if (!can.member) return null;
    const sees = s => !s || ((!s.key || can.key(s.key)) && (!s.project || can.project(s.project)) && (!s.path || can.path(s.path)));
    const ops = [];
    for (const op of ev.ops || []) {
      if (op.op === 'snapshot') ops.push({ ...op, calls: (op.calls || []).filter(c => sees(c.scope)) });
      else if (sees(op.scope)) ops.push(op);
    }
    return ops.length ? { ...ev, ops } : null;
  },
  // This machine's agents, speaker and delegations: the household's.
  'agent-recovery': () => can => can.member,
  'delegation-update': () => can => can.member,
  'voice-playing': () => can => can.member,
  // The frog's speech stops on every screen of a new turn (design/102): no content.
  'frog-cut': () => can => can.member,
  'frog-home': () => () => false, // the owner's frog moving to its new segment
  // Artifact gallery live updates (thumbnail ready, metadata/index changed, background inspection).
  'artifact-thumb': ev => can => (!ev.key || can.key(ev.key)) && (!ev.project || can.project(ev.project)) && (!ev.path || can.path(ev.path)),
  'artifact-enriched': ev => can => {
    if (ev.project && !can.project(ev.project)) return null;
    const items = (ev.items || []).filter(it => it && (it.key || it.project || it.path) && (!it.key || can.key(it.key)) && (!it.project || can.project(it.project)) && (!it.path || can.path(it.path)));
    return items.length ? { ...ev, items } : null;
  },
  'artifacts-changed': ev => can => !ev.project || can.project(ev.project),
  // Conversation Watch / Subscribe notifications (design/132): sent via broadcastToPerson
  // to authorized watchers only, and gated again here against live conversation/project visibility.
  'watch-activity': ev => can => !!ev.key && can.key(ev.key) && (!ev.project || can.project(ev.project)),
  'project-env': ev => can => can.member && (!ev.project || can.project(ev.project)),
  // Company AI Gateway config pings & budget/circuit-breaker alerts (design/125):
  // user-specific alerts are dispatched via broadcastToPerson to that user + admins.
  'ai-gateway': () => can => can.member,
  'ai-gateway-alert': () => can => can.member,
  'voice-state': () => can => can.member,
};
function narrowKeyMaps(ev, can) {
  const out = {};
  for (const [field, value] of Object.entries(ev)) {
    if (field !== 'type' && value && typeof value === 'object' && !Array.isArray(value)) {
      out[field] = Object.fromEntries(Object.entries(value).filter(([k]) => can.key(k)));
    } else out[field] = value;
  }
  return out;
}
function eventView(ev, can) {
  if (can.all) return ev;
  const rule = EVENTS[ev && ev.type];
  if (!rule) return null;
  const r = rule(ev)(can);
  if (r === true) return ev;
  return r || null;
}

module.exports = { LEVELS, ROUTES, ACCOUNT_ROUTES, ACCOUNT_DESKTOP, BEFORE_SIGN_IN, EVENTS, normalizePolicyPath, routeEntry, accountRouteEntry, levelAllows, checkRoute, eventView, isOwnerTier };
