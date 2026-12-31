// Help text and command lookup for the `dalan` CLI. Its only I/O is reading the package version for docs links, so `bin/dalan.mjs` can answer help
// requests before it loads the rest of the CLI.
import {parsedCommandOptions} from './cli-options.mjs';
import { docsUrl } from './docs-url.mjs';
import { requesterClientIds } from './requester-client-profile.mjs';

// The ordinary first job: one question that needs no repository or job file. Submit, wait and get help show these
// same lines, so the screens cannot drift apart. The question stands in double quotes: ownCommands leaves text in
// single quotes as it is, and someone who opened help through npx must read npx commands.
const FIRST_QUESTION = '"What does a database index do?"';
const LATER = ['dalan wait REQUEST_ID', 'dalan get REQUEST_ID'];
const FIRST_JOB = [
  'First job: a question that needs no repository or job file. This assumes a worker that is',
  'connected and listening for jobs. With more than one worker, add --worker NAME to pick one.',
  `  dalan submit --wait --brief ${FIRST_QUESTION}`,
  'On a terminal it prints the Request ID, then the answer when it arrives.', '',
  'To come back later instead, send it once without --wait; owner-digest keeps the result for you:',
  `  dalan submit --consumer owner-digest --brief ${FIRST_QUESTION}`,
  'Copy REQUEST_ID from the Request ID line it prints. When you are back, run in order:',
  ...LATER.map(command => `  ${command}`),
  'If a wait times out (exit 124), the job is still open: wait again; do not send it again.',
];
// The same two steps as one example line, for wait and get help.
const LATER_EXAMPLE = [`Example: ${LATER.join(', then ')}`, 'REQUEST_ID is the ID on the Request ID line that dalan submit prints.'];

// Order matters: it is the order of the help screens. `group` is where a command shows on the short screen;
// commands without a group only appear under `dalan help --all`, and internal maintenance commands only under
// `dalan help --internal`. Every command runs and has its own help either way.
export const COMMANDS = [
  { name:'attachment', summary:'Preview selected unpublished text locally', usage:'dalan attachment preview --repo OWNER/REPO --base SHA --path FILE [--path FILE ...] [--dir DIR] [--json]',
    detail:['Shows changed and omitted paths for the specified published base. Nothing is sent. Local attachment sending requires a future compatible bridge route.'] },
  { name: 'admission-accuracy', summary: 'Compare admission forecasts with observed starts', usage: 'dalan admission-accuracy --json [--worker W] [--since T]', detail: ['Reads local state without changing it. The default cohort covers jobs submitted in the last seven days.'] },
  { name: 'recent-jobs', summary: 'Find recent jobs you asked for in this bridge home', usage: 'dalan recent-jobs [--limit N] [--filter TEXT] [--json]',
    detail: ['Uses the most recent local owner receipts across sessions, not the operator inventory. Shows request ID, state, worker, creation time and a short redacted first line. Default limit 15, maximum 50; searches at most 80 receipts. Receipt-less jobs are not shown. Looking up a job does not cancel it.'] },
  { name: 'jobs', summary: 'Read a versioned page of jobs', usage: 'dalan jobs --json [--worker W] [--status S] [--since T] [--kind K] [--source S] [--limit N] [--cursor C]', detail: ['Reads local state without changing it. Default page size 100, maximum 1000. Pass next_cursor to --cursor for the next page. --since filters creation time (Nh, Nd, RFC3339, or all). See docs/operations.md#stable-read-interface for fields and compatibility.'] },
  { name: 'events', summary: 'Read a versioned page of lifecycle events', usage: 'dalan events --json [--since T] [--worker W] [--type TYPE] [--limit N] [--cursor C]', detail: ['Reads retained lifecycle events in ID order without changing state. A reason that can quote the worker carries text_is. Default page size 100, maximum 1000. --since takes Nh, Nd, RFC3339, or all. Pass next_cursor to --cursor for the next page. See docs/operations.md#stable-read-interface.'] },
  { name: 'relationships', group: 'operator', summary: 'Manage relationships and their publication grants', usage: 'dalan relationships list | end RELATIONSHIP_ID | publish RELATIONSHIP_ID (--grant org:NAME|repo:OWNER/NAME)... | publish RELATIONSHIP_ID --revoke [--json]', detail: ['Use publish RELATIONSHIP_ID --revoke to withdraw permission to publish results. Ending a relationship blocks new work. Existing jobs and read grants retain their own lifetimes.'] },
  { name: 'approve', summary: 'Confirm or decline a held job that is outside a worker relationship\'s standing scope', usage: 'dalan approve ID [--revision DIGEST [--decline]] [--json]',
    detail: ['A requester\'s job that asks for more than the standing scope (a repository the worker may not read) is held as confirmation_required. No job exists until you confirm.', 'With only ID it shows the exact preview and its revision. With --revision DIGEST it confirms that exact preview; --decline settles it with no job. A changed preview needs a new revision. This needs the operator key and a terminal: you type the first six characters of the digest shown, and a pipe is refused.', 'When one repository is the only thing that is not allowed yet, you can type `always` before the characters. Then all later jobs of that worker may read that repository, the same as dalan worker allow. dalan worker list shows it, dalan worker deny ends it. It is offered only in a terminal and never with --json.'] },
  { name: 'grants', group: 'operator', summary: 'List authority held by each enforcer', usage: 'dalan grants [--json]', detail: ['Shows relationship and grant lifetimes independently.'] },
  { name: 'try', group: 'start', summary: 'Try Dalan with a hosted MCP client, or on this computer only', usage: 'dalan try [--local | --public [--route NAME]] [--home DIR] [--port N] [--callback PATTERN]... [--verbose]',
    detail: ['In an interactive terminal, asks which agent will do the jobs: one on this computer (the default), or ChatGPT, Claude or Muse in the cloud. For a hosted client, Dalan asks Gozar for a public HTTPS route, shows what Gozar says about it (who can read the traffic, whether the address is stable, what it costs), and asks for consent before anything is exposed.',
      'Dalan checks the original public address and ends the trial when it detects a change or route loss. A temporary route lasts for the trial, 3 hours at most; Ctrl-C stops the run and Dalan asks Gozar to remove the route. If cleanup cannot be confirmed, it reports this. A route you saved with `dalan setup` is durable: ending the run never removes it. Keep private work out of a temporary demo.',
      'Choose this computer only, or pass --local, for a self-check with a built-in demo worker; then connect a local client. With no terminal (dalan try < /dev/null) it runs the local self-check and never opens a route.', '',
      'Options:', '  --local             this computer only', '  --public            public trial through a Gozar route', '  --route NAME        use the Gozar route with this name (Gozar decides what the name means); implies --public',
      '  --home DIR          bridge home; otherwise DALAN_HOME if set (defaults by mode below)',
      '  --port N            bridge port (default: the home\'s previous port, else 8799 or the next free port)', '  --callback PATTERN  local mode only: allow one more OAuth callback pattern; repeatable', '  --verbose           local mode only: also show how to connect an agent by hand', '',
      'Example: dalan try', 'Use the Home this run prints for follow-up commands. With no --home or DALAN_HOME, local mode uses ~/.local/share/dalan-trial, a temporary public trial creates a new home, and a saved stable route uses ~/.local/share/dalan-hosted. A home is reused only at the same public address. --port is the local bridge port, never the public port.', `In local mode, connect your own worker and review its first result: ${docsUrl('README.md', 'connect-your-own-worker')}`] },
  { name: 'setup', group: 'start', summary: 'Choose a public route, or set up a local agent client', usage: 'dalan setup [--route NAME | --cancel OPERATION_ID | --client NAME [--write] [--path FILE] [--command DALAN] [--home DIR]]',
    detail: ['Asks Gozar which routes can serve Dalan, shows what it returned, and saves your choice. It does not move a trial\'s client connection or install a background service; a new address needs a new client sign-in.',
      'With --route NAME, asks Gozar for the route with that name. Afterwards `dalan try --public` uses the saved route.', `With --client NAME (${requesterClientIds().join(', ')}), prints the MCP entry that registers \`dalan mcp\` with that agent on this computer, without reading or changing any settings or route.`,
      'Add --write to merge only the dalan entry into the client\'s own settings file, keeping every other server and setting. A file that is not plain JSON is refused and left as it is; Codex CLI uses TOML, so its entry is print-only. Running it again changes nothing.',
      '  --path FILE         with --write, merge into this file instead of the client\'s default one', '  --command DALAN     absolute path to the dalan program, when the client cannot find it on its PATH', '  --home DIR          absolute path of the running bridge home, for a trial or a bridge you started by hand', `Limits and features of each client: ${docsUrl('docs/clients/README.md')}`, '', 'Example: dalan setup', 'Example: dalan setup --client cursor --write'] },
  { name: 'service', group: 'operator', summary: 'Install, update, inspect or uninstall a long-running bridge service', usage: 'dalan service install|uninstall|migrate-workers|update|recover|go-back|auto-update|plugins|workspace|steward|status|open-address [options]',
    detail: ['Install the bridge as a background service that starts on its own, and publish it through a Gozar route.', '',
      'Install: dalan service install --worker NAME [--accept-same-uid] [--local | --route NAME] [--home DIR] [--enable-workspace] [--enable-t3] [--auto-update|--no-auto-update] [--write-units-only]',
      'With --local, the bridge serves an agent on this computer only: no route, no public address, no account. A hosted agent (ChatGPT, Claude, Muse) cannot reach it.',
      'With --route alone, Gozar supplies the public address and Dalan picks a loopback port. To use an HTTPS origin you already run, pass --public-url https://HOST --port N --target HOST:PORT instead, with optional [--lan-port N] [--verify-cmd COMMAND]. Dalan does not contact a route service for your own address; make sure it reaches the loopback port, or add --gozar to have Gozar register and check it.',
      'Uninstall: dalan service uninstall [--home DIR]. It stops the service and moves the data to <home>.removed-<date>; it does not erase it.',
      'New installs leave automatic updates off unless you pass --auto-update. An enabled timer checks daily. Existing preferences are preserved.',
      'Update: dalan service update [--check|--yes] [--retry] [--home DIR] [--json]. --check only reports availability. --retry tries a release again after a rollback.',
      'Updates install side by side, check every worker catalog, then restart and health-check the bridge. Failures attempt to restore the previous install and saved state; a failed rollback is reported.',
      'Recover: dalan service recover [--home DIR]. Run it when an update stopped part way; dalan service status shows that. Stop the service first and start it again afterwards; recover does neither (Linux: systemctl --user stop UNIT, then start UNIT, with the service name that install printed). It finishes the update, or puts the release from before it back. If it can do neither, it keeps the saved copy and says what stopped it.',
      'Go back: dalan service go-back [--yes] [--home DIR] [--json]. After an update that changed the format of your data, this puts back the older release with your settings and data from before it. Work done since then is lost. Without --yes it only says what would happen.',
      'Changed tool descriptors stage without switching. Refresh the hosted connectors when you explicitly switch with --yes. The timer never supplies --yes.',
      'Plugin updates: dalan service plugins on|off [--home DIR]. Register the folder once in Claude Code or Codex. Check dalan status for changes that need your approval.',
      'Repository tools: dalan service workspace on|off [--home DIR] changes the setting later and keeps your home, workers, grants and jobs. Refresh each hosted connector afterwards.',
      'Automatic updates: dalan service auto-update on|off [--home DIR]. Status: dalan service status [--home DIR] [--json] shows the last result.',
      'Steward schedule: dalan service steward on|off [--home DIR] runs one steward pass every five minutes: it publishes finished patches and, for its own recorded pull requests, sends fix jobs and records merged ones as used, as the policy says (a systemd user timer; Linux only for now). The bridge alerts if passes stop or fail.',
      'Public address closed: dalan service open-address [--home DIR]. When somebody closed the public address with another program, Dalan keeps running without it, and dalan status says so. This command shows the address and its terms and opens it after a person has typed the characters shown. It needs a terminal, and an agent cannot answer it for you.',
      'On macOS the service and its update timer are launchd agents that run while you are logged in. On Linux they are systemd user units.',
      'Use --worker once per worker for an empty home. To preserve existing repository allowlists, run `dalan service migrate-workers` first and omit --worker.',
      'The bridge listens on 127.0.0.1. For a Gozar target on another address, systemd forwards that target to the fixed loopback port.',
      'Migrate: dalan service migrate-workers --home DIR --source workers.json [--source workers.json ...] [--source-db DB ...] [--workspace-worker NAME ...] [--json]',
      '--source-db reads an old bridge database to help plan re-enrolment, without copying jobs or sign-ins. --workspace-worker enables workspace tools for a migrated named worker; execution still defaults to none.',
      'See docs/service-setup.md for routing and worker migration details.'] },
  { name: 'init', group: 'start', summary: 'Create a bridge home and its first worker profile', usage: 'dalan init --public-url URL (--worker NAME [--enable-workspace] | --legacy) [--json]',

    detail: ['Writes the built-in authorization server files and the first worker profile into the bridge home (DALAN_HOME).', 'It needs no running bridge.', '',
      'Options:', '  --public-url URL  the address clients will use to reach the bridge: https://HOST, or',
      '                    http://127.0.0.1:PORT when DALAN_LOOPBACK=1 is set', '  --worker NAME     create the first worker profile with this name', '  --enable-workspace allow this worker to use repository tools when the bridge enables them', '  --legacy          keep the settings of an older single-worker host instead of creating a profile', '  --json            print the result as JSON', '',
      'Example (a bridge on this computer only):', '  export DALAN_HOME="$HOME/.local/share/dalan-manual-trial"', '  export DALAN_LOOPBACK=1', '  dalan init --worker local --public-url http://127.0.0.1:8799'] },
  { name: 'connect', group: 'start', summary: 'Pair a worker client with the bridge', usage: 'dalan connect <subcommand> [options]',
    detail: ['Subcommands:', '  start --worker NAME [--minutes N]   open a pairing window (1 to 10 minutes, no extension)', '  pending [--json] [--verbose]        show attempts waiting for approval; --verbose adds all IDs',
      '  approve CODE --worker NAME          approve only the attempt with this code', '      [--plan-digest DIGEST]          approve the plan you previewed; refused if it changed',
      '                                      needs a terminal: type the first 6 digest characters',
      '      [--confirm-redirect URI]        required for a native client: the redirect you expect', '      [--replace]                     replace an existing connection for the worker',
      '  complete URL --worker NAME [--replace] [--json]', '                                      approve and finish a local loopback sign-in without a browser;', '                                      URL is the authorization URL the local client printed',
      '  list [--json]                       show connected workers', '  revoke NAME                         disconnect a worker', '  stop                                close the pairing window', '  reset                               clear pairing state',
      '  add-client --redirect-uri URI [--name NAME] [--json]   register an OAuth client', '  clients [--json]                    list OAuth clients', '  remove-client CLIENT_ID [--json]    remove an OAuth client',
      '  allow-callback PATTERN              allow another OAuth callback pattern', '  signal-token [--worker NAME] [--rotate] [--json]       show or rotate a worker signal token', '',
      'Examples (pair a worker named local):', '  dalan connect start --worker local', '  dalan connect pending', '  dalan connect approve CODE --worker local --confirm-redirect URI',
      'Replace CODE with the code that pending and the browser page both show.', 'For URI, use the callback you expect from your client\'s own configuration and compare it', 'with pending: do not approve when they differ or you cannot verify it.'] },
  { name: 'offer', group: 'everyday', summary: 'Offer work with one selected local text file',
    usage: 'dalan offer --file ASSIGNMENT.json --context-file RELATIVE.md --worker NAME --execution none|worker --json',
    detail: ['Uses the current bridge and the local operator-configured requester root. Use none for read-only; use worker for explicitly authorized implementation with a named worker, full pushed base SHA and writable scope. The owner route validates the evidence and preserves existing grants. JSON returns work IDs or a typed refusal, not the attachment.'] },
  { name: 'correct-active', summary: 'Replace active work and revoke its earlier grant',
    usage: 'dalan correct-active SUBAGENT_ID PRIOR_REQUEST_ID (--file ASSIGNMENT.json | --request-id ID --brief TEXT) --json',
    detail: ['Use the same subagent and give the correction a new stable request ID. The bridge revokes the earlier grant when it queues the replacement. It does not confirm that the old process stopped or that the replacement started.'] },
  { name: 'follow', summary: 'Follow up with the same Dalan subagent',
    usage: 'dalan follow SUBAGENT_ID PRIOR_REQUEST_ID (--file ASSIGNMENT.json | --request-id ID --brief TEXT) [--context-file RELATIVE.md] --json',
    detail: ['Use the subagent and request IDs printed by the earlier offer.', 'Choose a distinct request ID for the follow-up. It keeps the selected worker and can include one selected local text file.', 'If a reply is uncertain, look up that exact request ID before retrying.'] },
  { name: 'submit', group: 'everyday', summary: 'Queue a job for a worker', usage: 'dalan submit (--file PATH | --stdin | --brief TEXT) [options]',
    detail: ['Queues a job. Give it a JSON assignment (request_id, inputs, brief, ...) or, with --brief, plain text for a question that needs no files.', 'Prints the request ID.', '',
      'Options:', '  --file PATH | --stdin | --brief TEXT', '                            where the job comes from (exactly one). --brief makes a read-only job with', '                            no repository from TEXT, used exactly as typed', '  --repo OWNER/REPO         with --brief: the job is about this repository (the whole of it, secret files withheld)', '  --change                  with --repo: ask for a code change; without it the job only reads', '                            With --repo, --base says where the work starts: a commit, a branch, #N, or', '                            working-tree (your tracked changes and unpushed commits; read-only jobs)', '  --worker NAME             default: Dalan picks an allowed worker and can pass the job to another if that one', '                            disappears. Name a worker only when the job must stay with it', '  --eligible LIST           route one read-only result to explicit workers; job needs valid_until', '  --policy PATH             JSON routing policy and optional destination_revisions', `                            pool setup and worker flow: ${docsUrl('docs/pull-queue.md')}`, '  --thread ID               deliver the result to a T3 Code thread (optional integration)', '  --deliver none|t3:ID      delivery route (default: none; not with --thread). none names no consumer; t3:ID names that thread; resume:<harness>:<id> wakes that agent session with the result', '  --caller-waiting          the caller is waiting for the result in this call, so no wake is bound (not with --background)', '                            With none and a session consumer, also pass --wait on this submit, or name', '                            --consumer owner-digest and read with get/wait; otherwise the job is refused', '                            (consumer_unreachable) once the reachability check is on', '  --consumer NAME           who takes the result in: owner-digest (you), steward, t3:THREAD, or an agent', '                            session (the default inside Claude Code, Codex or OpenCode). With none, you read it (owner-digest)', '  --action TEXT             what the consumer will do with the result (up to 280 characters), e.g. "merge into v3-all if tests pass".', '                            Required on job format version 2', '  --review                  ask for a review of work already done',
      '  --tool FILE               attach owner-authorized tool JSON (requires --worker NAME)', '  --use-tool NAME           attach a tool the owner saved with dalan tool save (repeatable; requires --worker NAME)', '                            command = write; snapshot_read = read already-exported evidence',
      '  --w2-retain-seconds N       opt in to a minimum durable report lifetime (ordinary read-only work, no delivery)',
      '  --w2-accept-shorter-seconds N   explicitly accept this shorter lifetime instead',
      '                            use --file or --stdin with a stable request_id; retry with the same input and saved receipt',
      '  --wait                    wait for the result before returning', '  --timeout S               with --wait: seconds to wait, 1 to 3600 (default: 300)', '  --dry-run                 check the assignment and store nothing',
      '  --queue-anyway            queue even when the bridge would defer or warn', '  --refuse-defer            fail instead of deferring',
      '  --allow-scope-prune       when submit rejects unknown scope_paths entries, let it drop them and retry once',
      '  --minutes N               how many minutes of work this job is, as you judge it. A worker that the owner gives only',
      '                            shorter jobs is left out; if you named that worker, nothing is queued and the reply names others',
      '  --execution none|worker|host   who may run commands and tests for the job (default: the profile\'s default_execution, none for a new profile; if none, a new code change uses host when an owner-approved check is ready, otherwise worker: the worker may run them on its own machine). With worker or none, the change is NOT tested on your computer; the worker can still change files, run tests on its own machine and hand in a patch. To forbid commands, say so in the brief. Say none again on each correction or follow-up',
      '  --publication patch_only|branch|draft', '                            what Dalan may do with the checked patch. Left out, it stays a patch, unless the', '                            answer says that the owner\'s setting opens a draft (patch_only refuses it).', '                            branch and draft need a target branch (--base);', '                            without one the job is refused at submit',
      '  --base BRANCH             the branch the published patch targets, recorded with the job at submit;', '                            the receipt and dalan jobs show it (never the repository\'s default branch)',
      '  --attempt-pin WORKER      pin to a named worker, preventing hand-over; does not select the initial worker',
      '  --also-worker NAME[,NAME] another worker that may get this job, also when --worker names the first',
      '  --attempt-opt-out         prevent hand-over for this assignment (does not change the bridge setting)',
      '  --require-capability LIST      comma-separated backend capabilities the job needs (default: none)',
      '  --follows REQUEST_ID      link to a finished or cancelled job from this bridge home;',
       '                            its result is added to a plain-text brief when available and there is room.',
       '                            Otherwise only the link is recorded. Cannot combine with --eligible, --policy, or --revises.',
      '  --after REQUEST_ID        hold this job until that job (one from this home) ends, then submit it;',
      '                            workers do not see it while it is held. Cannot combine with --follows, --revises, routing, --tool or --dry-run.',
      '  --pass-result             with --after: add the earlier job\'s summary and result to this job\'s brief (prior-result.md, up to 64 KiB)',
      '  --on-failure run|cancel   with --after: when the earlier job did not complete, run this job anyway or cancel it (default cancel)',
      '  --revises REQUEST_ID      this job corrects that job (one you submitted). It cancels nothing: a worker still on it is told, and its result can no longer be accepted or applied. Send a new --revision',
      '                            A job that ended with no patch gets one replacement in total; a second is refused (replacement_limit), and one with unsettled effects waits (replacement_prior_effects_unknown).', '  --json                    print JSON', '',
      ...FIRST_JOB, '', 'Examples (a job from a JSON file):',
      '  dalan submit --worker local --execution none --consumer owner-digest --file first-job.json --json', '  dalan wait REQUEST_ID', '  dalan get REQUEST_ID', '  dalan decide REQUEST_ID accepted',
      '',
      'Replace REQUEST_ID with the request_id that submit prints. Read the report before you accept it.', `first-job.json and the full walk-through: ${docsUrl('docs/manual-setup.md', 'submit-finish-and-read-the-result')}`] },
  { name: 'forecast', summary: 'Preview a job’s admission without queuing it', usage: 'dalan forecast (--file PATH | --stdin | --brief TEXT) [options]',
    detail: ['Runs the same admission checks as dalan submit --dry-run. Nothing is queued or reserved.', 'Use submit input and worker options. --json prints the admission report.'] },
  { name: 'correct', summary: 'Submit a corrected version of a job', usage: 'dalan correct REQUEST_ID (--file PATH | --stdin | --brief TEXT) [options]',
    detail: ['Runs dalan submit --revises REQUEST_ID with the remaining submit arguments. It does not cancel the earlier job.', 'With --brief and no --repo, the correction is about the same repository at the same commit as the earlier job, and says so. If that job could change files, say it again with --change, or name the repository with --repo to let the worker only read. A limit to some paths stays either way, and files kept out of that job stay out; a job file can name other paths in scope_paths.'] },
  { name: 'desktop-notices', summary: 'Turn local finished-result desktop notices on or off', usage: 'dalan desktop-notices on | off', detail: ['Off by default. No job text appears in notices. Run dalan status to see whether a desktop notifier is available.'] },
  { name: 'status', group: 'everyday', summary: 'Show the bridge, queue and worker state', usage: 'dalan status [--all | --explain | --request ID] [--json]',
    detail: ['Prints one screen: whether Dalan is working, what is waiting and what you must do.', '', 'Options:', '  --all         every line: routes, declarations, backup, plugins and trust; with --json, the full unread list', '  --explain     describe the bridge state and recent metrics', '  --request ID  show one job’s state and timing without consuming its result', '  --json        print JSON', '  --support --json  print a short record for a support question; use the two together, alone', '', 'Example: dalan status --request REQUEST_ID --json'] },
  { name: 'get', group: 'everyday', summary: 'Show one job (or message) by ID', usage: 'dalan get ID [--peek | --w2-inbox | --w2-report | --w2-admission] [--json]',
    detail: ['Prints the job\'s state, progress, report and artifacts. A named reader or terminal marks a finished result as read; an unnamed piped read only peeks. Use --consumer to name the reader.', 'On a terminal it prints a short view; piped, or with --json, it prints the full JSON record.', '', ...LATER_EXAMPLE, '', 'Use --w2-inbox to check the original request’s durable return status without marking it read, acknowledging it, or downloading a report. It uses the original owner receipt.', '', 'Use --w2-report to read the exact archived report while its W2 promise still holds. It never marks the request read or falls back to legacy delivery.', '', 'If the original receipt saved W2 consent, both commands require the bridge to confirm that exact lifetime.', '', 'After an uncertain W2 submission, use --w2-admission to check the original saved receipt without resubmitting or reading a result.', '', 'Example (after an uncertain W2 submission): dalan get REQUEST_ID --w2-admission'] },
  { name: 'wait', group: 'everyday', summary: 'Wait for one or more jobs to finish', usage: 'dalan wait ID [ID...] [--timeout S] | wait --drained --producer-thread ID [--max-claimed N] [--max-queued N] [--timeout S]',
    detail: ['Waits until job ID reaches a final state, or until the timeout. With --drained, waits until your queue has drained.', '',
      'With several IDs (at most 20) it waits for all of them side by side. It comes back early when one of them has a question or a blocker. It prints the state of each job and marks nothing read: read each finished job with dalan get.', '',
      'A job can wait silently before a worker takes it. The default five minutes can expire before a worker that checks every 15 minutes comes back.',
      'Options:', '  --timeout S  seconds to wait: 1 to 3600 for a job (default: 300); 1 to 86400 with --drained (default: 1740)', 'A named reader or terminal marks a finished job read; an unnamed piped wait only peeks.', '',
      '--drained needs --producer-thread ID unless the command runs inside a Claude Code, Codex or OpenCode session, which supplies it.', '',
      'Exit status for a job: 0 finished, 3 blocker or question, 4 cancelled, 5 the worker is on a usage break, 124 timeout (the job is still open), 1 error.', 'With several IDs: 0 when all have finished; otherwise the first of these that fits one of the jobs: 3, 124, 5, 4.', '', ...LATER_EXAMPLE, 'To wait up to an hour: dalan wait REQUEST_ID --timeout 3600', 'Exit 124 leaves the job open; inspect it with dalan get before waiting again.'] },
  { name: 'listen', summary: 'Wait for a message, result or question', usage: 'dalan listen [--timeout SECONDS] [--json]',
    detail: ['Prints what waits for you and exits 0. It marks nothing read. Run it again after handling the items.',
      'Waits up to one hour by default. Use --timeout with 1 to 86400 seconds. With nothing waiting it exits 3.',
      'With --json the notice field holds the line, or null on timeout.'] },
  { name: 'inbox', group: 'everyday', summary: 'List jobs and messages that need you', usage: 'dalan inbox [--all | --producer ID] [--since RFC3339] [--json] | dalan inbox --mark-read [ID...] [--before RFC3339] | dalan inbox --repository OWNER/NAME [--json] | dalan inbox --notice [--json] | dalan inbox --turn [--all] [--json] | dalan inbox --messages [--json]',
    detail: ['Lists what needs you. A producer is the shell or agent session that submitted the job. Inside a Claude Code, Codex or OpenCode session, plain dalan inbox lists that session\'s jobs.', 'Outside a Claude Code, Codex or OpenCode session, plain dalan inbox lists every producer\'s jobs on this bridge home.', '--all lists every producer anywhere; --producer ID lists one.', 'The owner’s unread agent messages show the newest 20 by default; --all lists all of them, independent of the result age window. Listing marks no agent message read.', '', 'Options:', '  --since, --before  an RFC3339 time or a duration such as 72h or 3d', '', 'Default window: jobs updated in the last 72 hours. Questions are always listed. To see older results: dalan inbox --all --since all', '', 'A line marked "wake held: parent_stopped" is a result or question that did not reach your T3 thread because the thread\'s latest run was stopped. It stays queued and sends when the thread runs again; read it now with dalan get.', '', '--notice prints one line about this session’s finished jobs that no notice or list has shown yet, then never repeats them; with none it prints nothing. It looks back 7 days, marks nothing read and never fails, so a client can run it at session start.', 'Once a day for each repository, it adds one line when finished results there were never read, whichever session sent them.', '', '--repository OWNER/NAME lists those: finished one to seven days ago, not background work, never read, no decision. It marks nothing read.', '', 'Example: dalan inbox --all, then dalan get REQUEST_ID'] },
  { name: 'acknowledge-result', summary: 'Acknowledge a T3 result you received', usage: 'dalan acknowledge-result ID --event EVENT_ID --receipt REPORT_RECEIPT_ID [--json]',
    detail: ['Use the exact event ID from the received T3 notice and report receipt ID from dalan get ID --json.', 'Dalan binds the acknowledgment to your saved owner receipt and the original destination. Repeating with the same IDs returns the same acknowledgment.', 'Dalan records this separately from transport delivery and your review decision.'] },
  { name: 'decide', group: 'everyday', summary: 'Record your decision on a finished job', usage: 'dalan decide ID WORD [--note TEXT]',
    detail: ['Records your decision on a finished job. Review the report or patch first.', '', 'WORD is one of: accepted, applied, useful_no_change, useful_negative, not_useful.', 'Example: dalan decide REQUEST_ID accepted'] },
  { name: 'forge', summary: 'Record repository checks on the exact published head', usage: 'dalan forge record ID [--rerun] [--json] | dalan forge status [--json]',
    detail: ['Requires forge observation recording to be enabled on the owner bridge.',
      'record reads checks for the current published head; --rerun allows a newer opposite verdict on the same head.',
      'status is an operator-only summary. Repository checks are separate from bridge verification.'] },
  { name: 'materialize', summary: 'Publish a finished job\'s patch as a draft pull request, or preview the decision', usage: 'dalan materialize ID [--dir PATH] [--base BRANCH] [--approve | --standing-only] [--require-draft | --branch-only] [--new-operation] [--dry-run] [--json]',
    detail: ['Reads a current finished job and the owner grant for the selected bridge home.', 'Use --standing-only for completed jobs that already have standing publication permission.', 'With --dry-run it prints the decision and the patch files, and changes nothing.', 'The pull request targets the branch the job named at submit. A job that named none, or another --base BRANCH, is refused before pushing: Dalan never targets the repository\'s default branch on its own. The job\'s base commit must already be part of that branch, or Dalan refuses before pushing.', 'Otherwise, when the grant covers the repository (or asks for approval and you pass --approve), it commits the patch at the job\'s base commit in a temporary worktree of the clone in --dir (default: the current directory), pushes a new branch dalan/v1/HASH and, when your grant has "draft": true, opens a draft pull request.', '--require-draft refuses before any write when no draft pull request can be opened; --branch-only publishes the branch and never opens one.', '--new-operation starts a separate publication of the same job, linked to the earlier one, once every earlier one is settled (for example after dalan publication resolve ... abandon_with_tombstone).', 'It publishes only a job whose own owner checks passed, and never rebases: a base that moved since the check gets the original commit and a receipt line.', 'It never replaces an existing branch, never merges and records no decision.'] },
  { name: 'publication', summary: 'Show one publication of a finished job, or settle one Dalan could not confirm', usage: 'dalan publication show OPERATION_ID [--json] | dalan publication nonapplication OPERATION_ID branch|draft --evidence TEXT [--json] | dalan publication resolve OPERATION_ID accept_observed|proved_nonapplication|abandon_with_tombstone --reason TEXT [--json]',
    detail: ['Dalan keeps one record for each publication of a job: the branch, the optional draft pull request, what GitHub was asked and what was read back. OPERATION_ID is printed by dalan materialize as operation.', '', 'show            print the record, its stages and every read-back.', 'nonapplication  record what GitHub reported to show that the branch or draft stage did not happen, for example from the audit log. This is your own statement: Dalan does not read it back from GitHub, and nothing is sent to GitHub.', 'resolve         settle a publication that ended as indeterminate. Nothing is sent to GitHub.', '  accept_observed         the branch or draft that GitHub shows is the one Dalan sent, exactly', '  proved_nonapplication   you state that GitHub affirmatively reported the stage did not happen (record it first with nonapplication; Dalan does not verify it); a draft that did not happen is not opened again', '  abandon_with_tombstone  stop checking; the branch name stays reserved and is never reused', '', 'Example: dalan publication resolve REQUEST_ID~1 abandon_with_tombstone --reason "branch was deleted by hand"'] },
  { name: 'wake', summary: 'Resume the Claude Code session that asked for a job when its result is ready', usage: 'dalan wake on [--clarify]|off [--harness claude] | dalan wake status [--json] | dalan wake pair --isolation isolated-account|same-uid | dalan wake depair | dalan wake present | dalan wake record [--session ID] [--transcript PATH] [--cwd PATH] | dalan wake policy --zone IANA_ZONE [--quiet HH:MM-HH:MM[,...]] [--presence-required] [--max-per-chain N] [--max-per-binding-24h N] [--max-per-owner-24h N] [--max-attention-per-binding-24h N] [--max-attention-per-owner-24h N] | dalan wake threads on [--questions] [--helpers]|off|status | dalan wake threads limit --per-thread N --total N | dalan wake threads never add|remove thread:ID|account:ID | dalan wake w24 record host_receipt|installation|quiet_hours --evidence REF | dalan wake w24 status',
    detail: ['Off by default; dalan wake on turns it on. Until you do, every result waits in your inbox. When on, a job you hand to Dalan from Claude Code returns to that session: if the session has ended, Dalan resumes it once with a short message naming the job. --clarify also resumes it for a worker\'s question. Each wake is a model turn on your own plan. Quiet hours hold wakes; the result stays in the inbox.', '', 'Before dalan wake on, set your time zone with dalan wake policy --zone IANA_ZONE [--quiet HH:MM-HH:MM] and pair the installation with dalan wake pair --isolation isolated-account|same-uid.', '', 'dalan wake on also needs a passing W2.4 run recorded for each of host_receipt, installation and quiet_hours: dalan wake w24 record PART --evidence REF, where REF names the run. A record counts only on the release and host-receipt protocol it was made on; after an upgrade, record each part again. dalan wake w24 status shows each record and whether it counts.', '', 'By default at most 2 wakes per chain of jobs, and 4 per session or T3 thread and 8 in all in 24 hours. Set your own with dalan wake policy --max-per-chain N --max-per-binding-24h N --max-per-owner-24h N (positive whole numbers; one you leave out keeps its current value). Over a cap the result stays in the inbox and the job\'s delivery says why. A session still open is never resumed.', '', 'A result or question sent to a T3 thread starts a turn there, so it is a wake too: it needs dalan wake on (dalan wake on --clarify for questions), and quiet hours and the caps apply. A refused send stays in the inbox.', '', 'Agents in T3 Code threads have their own switch, dalan wake threads on, off by default. With it, a result that nobody read for 2 minutes reaches the thread that sent the job, and an idle thread starts a turn. One message names everything ready for that thread, and results wait 10 minutes after the last message. --questions does the same for a worker\'s question, without the 10 minutes. When a helper thread that another T3 thread started is gone, --helpers tells the nearest thread above it. --helpers can also hold back a message to a helper that still exists: T3 starts the threads above it when its turn ends, so each of them must be allowed and open. At most 20 turns per thread and 100 in all start in 24 hours; the last 5 and 20 of them are for questions. dalan wake threads limit --per-thread N --total N sets your own limits. dalan wake threads never add account:ID or thread:ID excludes one: its results wait in the inbox. A stopped, archived or settled thread gets nothing. It needs a time zone (dalan wake policy --zone IANA_ZONE), keeps quiet hours, and needs no W2.4 record, so an upgrade leaves it on. dalan wake threads status shows the turns started and any that read nothing within 10 minutes.', '', 'A woken turn has no terminal, so Dalan grants no permission: your Claude Code settings must already allow mcp__plugin_dalan_dalan__dalan_work_recover, or dalan wake on and each wake refuse (resume_tools_not_permitted). A woken turn that reads nothing for 10 minutes stops wakes until dalan wake on (resume_no_fetch).', '', 'dalan wake off turns off every session\'s wake and stops every wake not yet accepted. dalan wake on later does not turn those sessions back on for jobs they handed over before it: those results wait in the inbox. A job handed over after dalan wake on wakes its session again.', '', 'dalan wake status --json shows whether wake is on, whether the installation is qualified, each W2.4 record and whether it counts, and the last wakes.', 'The runner is dalan resume-run, started by the bridge; you do not run it.'] },
  { name: 'steward', summary: 'Publish finished patches, send fix jobs for their pull requests and record merged ones', usage: 'dalan steward tick [--dry-run] [--json] | check [--json] | status [--json] | adopt OWNER/REPO#N [--json]',
    detail: ['Runs the chores an owner repeats after each job, from the policy file steward.json in the bridge config folder.', '', 'tick     run one pass: publish finished patches, and, for its own recorded pull requests that GitHub shows as unchanged by others, send fix jobs and record merges, as the policy says. A finished fix is kept for you to apply. --dry-run only prints what it would do.', 'check    validate the policy file and print what the next pass would do. It changes nothing.', 'status   show the last pass and the state of each pull request the steward watches.', 'adopt    tell the steward that the current head of a pull request Dalan opened by hand is Dalan\'s. An adoption alone does not prove publisher identity or authorize automatic repair.', '', 'It never merges, never touches a pull request a person pushed to, and publishes only where materialize.json already grants standing permission.', `See ${docsUrl('docs/features/steward.md')}.`] },
  { name: 'apply', group: 'everyday', summary: 'Apply a finished job\'s patch to a directory', usage: 'dalan apply ID [--dir PATH] [--dry-run] [--release]',
    detail: ['Applies the patch from a finished job to a directory (default: the current directory) and records the decision "applied" for you, after the patch is written.', 'There is no need to accept the job first.', '--dry-run writes and records nothing: it checks that the patch fits, lists the files it would write, and names those that can run code on your computer later.', 'If the write fails, the files are put back and the job stays not applied. If the process dies before the bridge confirms, `dalan get` shows the apply as uncertain; run apply again to resolve it. If the checkout was left partly changed, the error names the files and the recovery steps; "dalan apply ID --release" gives up the uncertain apply on purpose and touches no file.'] },
  { name: 'mcp', group: 'everyday', summary: 'Serve local requester tools over MCP stdio', usage: 'dalan mcp [--client NAME]',
    detail: [
      'Runs a local MCP server on standard input and output for an agent on this computer (Claude Code, Codex, Cursor, Gemini CLI and others).',
      'Job tools: dalan_submit, dalan_forecast, dalan_jobs, dalan_inbox, dalan_cancel, dalan_accept, dalan_correct, dalan_wait, dalan_result, dalan_artifact, dalan_questions, dalan_answer, dalan_status, dalan_tools.',
      'Publishing: dalan_publish previews, or with dry_run false opens, a finished job\'s patch as a draft pull request from a local clone. It never approves.',
      'Job notes: dalan_note adds context to a job you submitted using its saved owner receipt. It does not answer a question.',
      'Continuing work: dalan_work_offer, dalan_work_recover, dalan_work_artifact, dalan_work_follow, dalan_work_correct, dalan_work_questions, dalan_work_answer, dalan_work_withdraw, dalan_work_use.',
      'Messaging: dalan_note adds a note to a job you submitted; dalan_tell queues a worker message; dalan_untell withdraws an unacknowledged message.',
      'Delegation: dalan_delegate (requires the MCP Tasks extension).',
      `--client NAME (${requesterClientIds().join(', ')}) selects the local client profile. Print its configuration with dalan setup --client NAME.`,
      'It lists eleven tools: ten everyday ones and dalan_more, which reaches most of the rest. DALAN_TOOLS=full in its environment lists all.',
      'With an explicit client profile, Tasks stay off unless the profile supports negotiation and the client requests the Tasks extension.',
      'The gemini-cli client profile uses ordinary tools for job results and questions, without Tasks.',
      'The server uses the same local admin socket access as the CLI.',
      'Only protocol messages go to standard output; logs go to standard error. See docs/local-agent-mcp.md.',
    ] },
  { name: 'worker', group: 'operator', summary: 'Add or remove a worker, run one on this computer, and choose its repositories', usage: 'dalan worker run NAME [--max 60m] [--quiet|--show-output] [--allow-agent-settings] [--unconfined] -- COMMAND... | worker add|remove NAME [--json] | worker allow|deny NAME OWNER/REPO [--json] | worker list [NAME] [--json] | worker migrate-repos [--json] | worker prompt NAME [--for muse|chatgpt] [--json]',
    detail: ['Subcommands:', '  run NAME [--max 60m] [--quiet|--show-output] [--allow-agent-settings] [--unconfined] -- COMMAND...', '                          wait for jobs as this worker and start COMMAND for each one, in a new folder, with the job text as its last argument; you see each job\'s title, that it runs, and what came out (--show-output also shows all that COMMAND prints, --quiet none of it); Ctrl-C stops the runner. Example: dalan worker run NAME -- opencode run --standalone --auto (OpenCode 1.x: without --standalone)', '                          Beside `dalan try`, COMMAND is kept in the folder of its job: it cannot change your other files or read your home folder, and can use the network. Where this computer cannot do that, Dalan asks first; --unconfined lets it work with your own rights.', '                          With an installed service, COMMAND runs with your own rights, without a sandbox. The text of a job can come from outside, for example from a GitHub issue that your agent read.', '                          A commit that is on no branch of the repository, such as a pull request from a fork, is refused when it holds settings for an agent (.claude/, .mcp.json, .opencode/ and so on), because the agent could run them at once. --allow-agent-settings takes it all the same.', '  add NAME                add a worker with no repository access; restart the service afterwards', '  remove NAME             remove a worker, fence its claimed jobs and revoke its connection', '  allow NAME OWNER/REPO   let a worker use a repository', '  deny NAME OWNER/REPO    stop a worker using it', '  list [NAME]             show each worker\'s repository access', '  prompt NAME             print a standing prompt for an existing worker', '  prompt NAME --for APP   print the text to paste once into that app (muse), so that it checks for jobs by itself; for an app that cannot (chatgpt), say so', '  migrate-repos           convert an old repository policy; stop the service first', 'Before migration, make a consistent backup and run under the stopped service’s own HOME and environment. With --json, confirm database and workers_file both point to that service.', 'After migration, use dalan doctor --json and dalan worker list --json to review the result. See docs/dalan-upgrade.md#pre-upgrade-checklist for the full order.'] },
  { name: 'run', summary: 'See and control the runs that attached tools started on this computer', usage: 'dalan run list | get RUN_ID | tail RUN_ID [--offset N] [--lines N] [--wait MS] | files RUN_ID [PATH [--grep REGEX] [--offset N]] | cancel RUN_ID | purge [--json]',
    detail: ['A job\'s sender can attach command tools with dalan submit --tool FILE. A worker that calls one starts a run here, in its own systemd user unit, and follows it with short calls. These commands are the owner\'s own view of the same runs.', '', 'Subcommands:', '  list                   recent runs, newest first', '  get RUN_ID             the run record and, once it ended, its manifest', '  tail RUN_ID            redacted output from a byte offset (default 0), or the last N lines with --lines', '  files RUN_ID [PATH]    list the files a run wrote, read one, or search it with --grep', '  cancel RUN_ID          stop a run (SIGTERM, then SIGKILL after 10 seconds)', '  purge                  delete the logs and files of every finished run (manifests stay)', '', 'Environments and resources a tool may name are defined in lent-exec.json next to checks.json.'] },
  { name: 'tool', group: 'operator', summary: 'Register tools and choose which workers may call them', usage: 'dalan tool add --file PATH | remove NAME | list | grant NAME WORKER [--for DURATION] | revoke NAME WORKER | save --file PATH | saved | unsave NAME [--json]',
    detail: ['Manages the owner-side tool registry. A worker sees and calls only the tools granted to it. Changing the registry never changes the advertised MCP tool list.', '', 'Subcommands:', '  add --file PATH         register a tool from a JSON file: name, description, class (read|write), inputSchema, handler', '  remove NAME             remove a tool and its grants', '  list                    show tools, classes, schema hashes and granted workers', '  grant NAME WORKER [--for DURATION]  let a worker call a tool, optionally only for a duration such as 2h or 7d; list shows each grant age and expiry', '  revoke NAME WORKER      stop a worker calling a tool', '  save --file PATH        validate a per-job tool definition and save it so any agent can attach it by name (dalan submit --use-tool NAME)', '  saved                   list saved tools', '  unsave NAME             delete a saved tool'] },
  { name: 'checks', summary: 'Turn on tested results for a repository', usage: 'dalan checks enable OWNER/REPO [--dir CHECKOUT] [--check ID] [--argv JSON] [--setup JSON] [--inputs a,b] [--companion JSON] [--yes] [--json] | list [--json] | disable OWNER/REPO [ID]',
    detail: ['Lets jobs on a repository run its tests on this computer, so results come back tested instead of as untested patches.', '',
      'enable reads the repository (--dir, or the bridge\'s own mirror), shows the setup and test command it detected and the limits it will apply, asks y/N, then writes the owner check entry and the host-check allowlist pair. Existing files are backed up (five backups kept). It also turns host checks on for the installed service when this computer can, and prints the restart command.',
      'If no readable mirror is available, pass --dir CHECKOUT or --argv JSON.',
      'Host checks need Linux. On macOS and Windows nothing is written.', '',
      'Options:', '  --dir CHECKOUT  a clone to detect from', '  --check ID      the check ID (default: default)', '  --argv JSON     the test command as a JSON array, instead of the detected one', '  --setup JSON    {"argv":[...],"inputs":[...]} or a JSON array: a command that fetches dependencies, run once per dependency change with network', '  --inputs a,b    files whose contents decide when setup runs again', '  --companion JSON {"repo":"OWNER/REPO","path":"FILE","digest":"SHA256"}: the file at the pinned commit that names a second repository the check reads. The digest is sha256 of the file\'s bytes at that commit (git cat-file blob REV:FILE | sha256sum). A job whose pinned commit has other bytes is refused before any setup runs', '  --yes           do not ask (needed when there is no terminal)', '',
      'list shows each check and whether it is allowed to run. disable removes the allowlist pair and its check entry.', `Guide: ${docsUrl('docs/features/tested-results.md')}`] },
  { name: 'doctor', group: 'operator', summary: 'Check the host setup', usage: 'dalan doctor [--readiness | --checks | --auth [--worker NAME]] [--json]',
    detail: ['Reports whether this host can run jobs.', '', 'Options:', '  --readiness  read the private install record only, without starting or contacting the bridge', '  --checks  lint the owner\'s checks.json instead (local only)', '  --auth    walk the public MCP URL as an OAuth client: challenge, discovery, sign-in, token, tools. Needs a running bridge and a resource-url file in this home.', '            It approves one pairing for the worker through the owner socket and revokes it after. A worker that already has a connection is not touched: only the steps that need no approval run (exit 2).', '  --worker  the worker to walk with --auth (required when several are configured)', '  --json    print JSON'] },
  { name: 'paths', summary: 'Print where Dalan keeps its files', usage: 'dalan paths [--json | --workspace-root | --config-root | --data-root | --state-root]' },
  { name: 'pause', group: 'operator', summary: 'Stop handing out new jobs for a while', usage: 'dalan pause --reason TEXT [--for 30m | --until TIME] [--json]',
    detail: ['Workers finish what they hold; new jobs wait. The pause ends by itself, also after a restart of Dalan, and the answer says when.', '', 'Options:', '  --reason TEXT  why, shown in dalan status (required)', '  --for LENGTH   how long, in minutes or hours: 30m, 2h (default: 60 minutes; at most 24 hours)', '  --until TIME   when it ends, with the time zone: 2026-12-24T18:30:00Z', '', 'Pause again to set a new end. dalan resume ends the pause now.'] },
  { name: 'resume', group: 'operator', summary: 'Resume handing out jobs', usage: 'dalan resume' },
  // Reachable, but not on the first screen.
  { name: 'backup', summary: 'Copy the bridge database, safe while the bridge runs', usage: 'dalan backup [--out FILE] [--keep N] [--json]',
    detail: ['Writes a complete, consistent copy of the bridge database (mode 0600), encrypted to the storage key in bridge.db.secrets, and prints its path, size and schema version. The bridge can keep running. Keep that key backed up apart from the copy: the copy cannot be opened without it.', 'Without --out the copy is named bridge.db.backup-<UTC time>.bak beside the database. An existing file is never overwritten. Dalan keeps the newest two copies in all, with those of its own backup check and of an update; set --keep N to change that. The copy that an update makes before it changes the database stays beside them until a later update. A copy with a name that you gave with --out is never removed.', 'The copy holds the database only; see docs/operations.md#backups for the keys and other files a full recovery needs.'] },
  { name: 'restore', summary: 'List or restore a backup of the bridge database', usage: 'dalan restore --list [--dir DIR] [--json] | dalan restore FILE [--yes] [--json] | dalan restore FILE --archive OUT [--json]',
    detail: ['--list shows the copies made before upgrades and by dalan backup, with their schema version and whether this Dalan can open each one.', 'restore FILE checks the file (a pre-upgrade copy is encrypted to your storage key), then prints a plan. With --yes it checks the copy against the newest witness checkpoint and runs restore-check on it first; only then does it move the current database aside under a kept name (never deletes it) and put the copy in place. The service must be stopped first.', 'A stale copy, a copy with no checkpoint, or any jobs made after the copy are refused (archive-only); --archive OUT writes the copy read-only outside the home instead. See docs/dalan-upgrade.md#go-back-to-an-earlier-version.'] },
  { name: 'quiesce', summary: 'Drain new work and seal mutations for restart', usage: 'dalan quiesce on|off|status|drain [--stop-checks]|seal [--json]',
    detail: ['drain stops new offers and claims while workers can progress, ask and consume answers, renew, or finish work they hold. seal stops further changes, including worker reads that would update the lease. Wait for status to report phase sealed before stopping the bridge and copying state.', '', 'drain --stop-checks also stops the checks still running on this computer. They are recorded as interrupted, not failed, and Dalan starts them again by itself after the restart.', '', 'on selects the legacy freeze. off reopens the gate. A restart also reopens the gate.'] },
  { name: 'artifact', summary: 'Download a job artifact', usage: 'dalan artifact ID --output PATH' },
  { name: 'delete', summary: 'Delete a finished or cancelled job and its stored result', usage: 'dalan delete ID',
    detail: ['Only the owner can delete a job. The stored result and its artifacts can no longer be read, even inside the 30 day retention floor, and a note that the job was deleted stays. Dalan then removes the files from disk; that can finish later.', '', 'After this, dalan get, dalan artifact and dalan_result answer with the typed refusal "deleted", never an empty result. A job that is still queued or running must be cancelled first.', 'Example: dalan delete REQUEST_ID'] },
  { name: 'cancel', summary: 'Cancel a job', usage: 'dalan cancel ID [--reason TEXT]',
    detail: ['Withdraws a job.', '', 'Scope controlled: the job. Its authority is withdrawn, so a result sent after this is kept as audit evidence and is not accepted.', 'Not controlled: worker compute. A worker that already holds the job may still run and report late. Nothing here proves it stopped (compute_stopped stays false until a stop is verified).', '',
      'The output carries a scope block that states both, and the lifecycle log records a withdraw_work event with the job as its scope.', 'Example: dalan cancel REQUEST_ID --reason "no longer needed"'] },
  { name: 'cancel-if-queued', summary: 'Withdraw a queued job; optionally require keyed proof it was never accepted',
    usage: 'dalan cancel-if-queued ID [--command-key KEY] [--json]',
    detail: ['Use the exact bridge work ID. --command-key returns a durable disposition and protects jobs that were accepted previously, even if they requeued. Replay the identical key if the reply is lost.',
      'Only a matching withdrawn_while_queued receipt permits local fallback. already_accepted keeps the original job; recover already_terminal or reconcile acceptance_unresolved.',
      'Without --command-key the legacy current-queue check and response are unchanged; that response is not a proof of never-accepted work.',
      'Example: dalan cancel-if-queued WORK_ID --command-key withdraw-WORK_ID --json'] },
  { name: 'accept', summary: 'same as: dalan decide REQUEST_ID accepted', usage: 'dalan accept ID [--note TEXT]' },
  { name: 'reject', summary: 'same as: dalan decide REQUEST_ID not_useful', usage: 'dalan reject ID [--note TEXT]' },
  { name: 'note', summary: 'Add a note to a job', usage: 'dalan note ID (TEXT | --stdin) [--json]' },
  { name: 'questions', summary: 'List a job\'s open worker questions', usage: 'dalan questions ID [--json]' },
  { name: 'answer', summary: 'Answer a worker question', usage: 'dalan answer ID QUESTION_ID (TEXT | --stdin) [--json]' },
  { name: 'decline', summary: 'Decline a worker question so it is no longer asked', usage: 'dalan decline ID QUESTION_ID [--json]',
    detail: ['Ends an open clarification without an answer. A running worker sees the decline and can report what it has; a job parked on the question ends blocked as question_declined.', 'Example: dalan decline REQUEST_ID QUESTION_ID'] },
  { name: 'tell', summary: 'Send a worker-inbox message, linked to open work or as the answer to a message from an agent', usage: 'dalan tell [--worker NAME] [--work ID | --reply MESSAGE_ID] (TEXT | --stdin) [--json]' },
  { name: 'untell', summary: 'Withdraw a message', usage: 'dalan untell MESSAGE_ID [--worker NAME] [--json]' },
  { name: 'audit', summary: 'Show the audit trail', usage: 'dalan audit [--since RFC3339]' },
  { name: 'claims', summary: 'List active worker claims', usage: 'dalan claims [--json]' },
  { name: 'pool', summary: 'Show or set a worker pool\'s seat cap K', usage: 'dalan pool show [--json] | dalan pool set-cap WORKER K|live --generation N [--json] | dalan pool set-width WORKER N|default --evidence TEXT --generation N [--json] | dalan pool set-start WORKER MS|default --evidence TEXT --generation N [--json]',
    detail: ['K counts every charged seat of the worker across principals and connections, including held claims and claims whose host work is not proved stopped.', 'By default K is the worker\'s job limit from limits.json (worker_max_claims, otherwise the lane and claim caps); set-cap WORKER live returns to it.', 'A lower K refuses new claims while over the cap; it releases nothing.', 'Each write names the generation that dalan pool show printed; a stale generation is refused.', '',
      'Route width: one poll of a worker starts at most this many new jobs. With no record it is 1. dalan pool set-width WORKER N --evidence "why" --generation N records a wider route, never above the worker job limit; set-width WORKER default removes the record. The generation is the width-generation dalan pool show prints.', '',
      'Pending-start: how long a granted job may wait to start. With no record the route is unqualified and the bridge-wide start bound applies. dalan pool set-start WORKER MS --evidence "how this route was shown to start within MS" --generation N records a bound of at most 90000 ms for one route; set-start WORKER default removes it. It uses the same generation as set-width.', '',
      'Tenant: the bridge owner is the one tenant. dalan pool enroll-tenant WORKER owner --cap C --generation N records C_t; it limits nothing while one tenant is enrolled.', 'A second tenant is refused (tenant_enrollment_refused) with the reasons named.'] },
  { name: 'settlement', summary: 'Acknowledge a settlement incident, attest the bridge clock, or reconcile a version-skew pause', usage: 'dalan settlement ack INCIDENT_ID | attest-clock | reconcile-version | reconcile REQUEST_ID | attest-unable REQUEST_ID' },
  { name: 'input', summary: 'Withdraw a sealed file as a job input, or grant it again as a new generation', usage: 'dalan input revoke ARTIFACT_ID | dalan input regrant ARTIFACT_ID [--json]',
    detail: ['revoke: every open job that names the file stops before it starts again and shows input_scope_revoked; each keeps its original deadline. A running claim is not cancelled.', 'regrant: the same bytes become a new generation. Jobs bound to the old generation stay stopped; a new job must name the new generation.'] },
  { name: 'abandon', summary: 'Release a stuck claim', usage: 'dalan abandon ID [--reason TEXT]',
    detail: ['Releases the active claim on a job and queues the job again.',
      'If the run may still be working and nothing proves it can do nothing more (it can act outside Dalan, or its worker is no longer in workers.json), its grant ends but the job and its lane stay held until its stop is proved or you retire it (dalan retire); the output says so (lane: held) and its scope is the revoked grant.', '', 'Scope controlled: the claim. It is released and its claim id stops working.', 'Not controlled: the worker session. It is not stopped, and it may keep running until it sees that the claim is gone.', '',
      'The output carries a scope block that states both, and the lifecycle log records a detach event with the claim as its scope (a revoke_grant event when the lane is held).', 'Example: dalan abandon REQUEST_ID --reason "worker stuck"'] },
  { name: 'resume-run', internal: true, summary: 'Resume a Claude Code session with a Dalan result message (started by the bridge)', usage: 'dalan resume-run claude SESSION_ID EFFECT_ID PROMPT' },
  { name: 'retire', summary: 'Free the lane of a held job without stop proof (owner, off by default)', usage: 'dalan retire list|decide REVIEW_ID --generation N|relink REVIEW_ID --reason R|policy show --pool W|policy set --pool W --generation N [...]',
    detail: ['A job whose run went quiet without proof that it stopped keeps its lane. Retirement is the owner\'s audited, opt-in way to free that one lane anyway, accepting that the old run may still be working.', '',
      'Off by default. Turn it on per worker with dalan retire policy set --pool WORKER --generation N --enabled true.', 'Each held job gets one review. A retirement needs the policy\'s cooling time (30 minutes by default) to pass, the daily allowance (one per 24 hours) left, and no live write tool grant for the old run (revoke it first; the lane is then freed when the host shows the run stopped, or when you retire the charge).',
      'An undecided review is retained at its cutoff (24 hours) and the lane stays charged; dalan retire relink opens a fresh linked review.', 'dalan abandon of a held job never retires it: it names no generation, so it is refused as generation_required. Retire with dalan retire decide REVIEW_ID --generation N.'] },
  { name: 'reconcile', internal: true, summary: 'Reconcile one job record with the bridge', usage: 'dalan reconcile ID [--adopt]' },
  { name: 'verify-stops', internal: true, summary: 'Re-check host stop evidence for a job whose claim reports claim_effects_unverified', usage: 'dalan verify-stops [ID] [--json]' },
  { name: 'integrate', summary: 'Record that a result was used on a commit of yours', usage: 'dalan integrate ID --revision SHA --receipt REF [--report-receipt ID --result-digest SHA256] [--reason TEXT]',
    detail: ['Records that the result was used: the commit on your branch that holds it, and where that use can be seen.', '--revision is the 40-hex commit SHA. --receipt is a PR URL or repo@ref. Both are required. Supply both --report-receipt and --result-digest to bind the use to the exact result.', 'Run it again with the same revision and it returns the first record; a different revision is refused as integrated_revision_conflict.', 'The result shows as used in `dalan get ID --json` (use_states) and counts in `dalan status`. Strict outcome_stages distinguishes the exact result evidence from legacy use_states. A fetch or a verified result does not prove use; a pushed branch does not prove landing.'] },
  { name: 'metrics', summary: 'Show bridge metrics', usage: 'dalan metrics [--since RFC3339] [--json]' },
  { name: 'rejections', summary: 'Summarize rejected jobs', usage: 'dalan rejections [--since RFC3339] [--log PATH] [--json]' },
  { name: 'backfill-objectives', internal: true, summary: 'Backfill objective records', usage: 'dalan backfill-objectives [--dry-run] [--json]' },
  { name: 'break', summary: 'Record or clear a capacity break', usage: 'dalan break (--reason TEXT [--since RFC3339] | --clear) [--worker NAME] [--json]',
    detail: ['Defaults to the profile\'s only worker. With multiple workers, pass --worker NAME.'] },
  { name: 'breaks', summary: 'List capacity breaks', usage: 'dalan breaks [--worker NAME] [--json]',
    detail: ['Defaults to the profile\'s only worker. With multiple workers, pass --worker NAME.'] },
  { name: 'learned', summary: 'Show or clear learned limits', usage: 'dalan learned [--clear] [--json]' },
  { name: 'break-usage-backfill', internal: true, summary: 'Backfill usage for a capacity break', usage: 'dalan break-usage-backfill --id N [--log PATH] [--json]' },
  { name: 'as-init', internal: true, summary: 'Create built-in authorization server files (older form of init)', usage: 'dalan as-init --public-url https://HOST [--json]' },
  { name: 'as-rotate-keys', summary: 'Rotate the authorization server keys', usage: 'dalan as-rotate-keys [--jwks-only|--cookies-only] [--json]  (stop the bridge first)' },
  { name: 'prepare-deps', internal: true, summary: 'Prepare dependencies for a source directory', usage: 'dalan prepare-deps SOURCE_DIRECTORY [--go|--pnpm] [--json] [--replace-invalid] | dalan prepare-deps --prune [--keep N]' },
];

const GROUPS = [['start', 'Getting started'], ['everyday', 'Everyday'], ['operator', 'Operator']];
const find = name => COMMANDS.find(c => c.name === name);
const section = (title, rows) => [`${title}:`, ...rows.map(c => `  ${c.name.padEnd(10)} ${c.summary}`)];

export function shortHelp() {
  return ['Dalan: hand bounded jobs to a worker agent, follow their progress and review the results.', '',
    'Usage: dalan <command> [options]', '',
    ...GROUPS.flatMap(([key, title]) => [...section(title, COMMANDS.filter(c => c.group === key)), '']),
    'Environment:', '  DALAN_HOME   bridge home commands use: the Home line a run prints (local: ~/.local/share/dalan-trial)', '',
    'Start here:  dalan try',
    'Details:     dalan <command> --help', 'More:        dalan help --all', 'Version:     dalan --version', ''].join('\n').trimEnd();
}

const width = Math.max(...COMMANDS.map(c => c.name.length)) + 2;
const rows = commands => commands.map(c => `  ${c.name.padEnd(width)}${c.summary}`);

export function fullHelp() {
  return [shortHelp(), '', 'Other commands:', ...rows(COMMANDS.filter(c => !c.group && !c.internal)), '',
    'Internal maintenance commands: dalan help --internal'].join('\n');
}

export function internalHelp() {
  return ['Internal maintenance commands. Operators run these for recovery or upgrades; a normal setup does not need them.', '',
    ...rows(COMMANDS.filter(c => c.internal)), '', 'Details: dalan <command> --help'].join('\n');
}

export function commandHelp(name) {
  const c = find(name);
  if (!c) return null;
  return [`${c.summary}.`, '', `Usage: ${c.usage}`, ...(c.detail ? ['', ...c.detail] : []), '', 'Other commands: dalan help --all. Internal maintenance commands: dalan help --internal.'].join('\n');
}

function submitShortHelp() {
  return ['Queue a job for a worker.', '', 'Usage: dalan submit (--brief TEXT | --file PATH) [options]', '',
    '  --brief TEXT       the job in your own words',
    '  --file PATH        read a JSON assignment',
    '  --repo OWNER/REPO  with --brief: the repository the job is about (add --change for a code change)',
    '  --worker NAME      choose the worker when there is more than one',
    '  --wait             wait for the result',
    '  --json             print JSON', '',
    ...FIRST_JOB, '',
    'Example: dalan submit --repo OWNER/REPO --brief "Why does the login test fail?"',
    '', 'All options: dalan submit --help --all'].join('\n');
}

function distance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

export function suggest(name) {
  const scored = COMMANDS.map(c => ({ name: c.name, d: c.name.startsWith(name) && name.length >= 2 ? 1 : distance(name, c.name) }));
  const best = scored.sort((a, b) => a.d - b.d)[0];
  return best && best.d <= Math.max(1, Math.min(2, Math.floor(name.length / 3))) ? best.name : null;
}

const FREE_TEXT = new Map([
  ['note', {flags:['--json','--stdin'], values:[]}],
  ['answer', {flags:['--json','--stdin'], values:[]}],
  ['tell', {flags:['--json','--stdin'], values:['--worker','--work','--reply']}],
]);

function wantsHelp(command, rest, freeTextCommandHelp) {
  // What follows `--` in `worker run` belongs to the command it starts.
  if (command.name === 'worker' && rest[0] === 'run' && rest.includes('--')) rest = rest.slice(0, rest.indexOf('--'));
  const parsed=parsedCommandOptions(command.name,rest);
  if(parsed) { try { parsed.assertRequiredValues(); } catch { return false; } }
  if (parsed ? !parsed.has('--help')&&!parsed.has('-h') : !rest.includes('--help')&&!rest.includes('-h')) return false;
  const freeText = FREE_TEXT.get(command.name);
  if (freeText && !freeTextCommandHelp) return false;
  // Ordinary commands already accept long help anywhere. Short help is also
  // accepted after flags, but not as a value (e.g. submit --brief -h).
  if (!freeText && rest.includes('--help')) return true;
  const usage = [command.usage, ...(command.detail ?? [])].join('\n');
  const values = freeText?.values ?? [...usage.matchAll(/(--[a-z][a-z-]*)[ \t]+(?:[A-Z][A-Z0-9_.:/-]*\b|none\|worker|org:NAME)/g)].map(match => match[1]);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') return true;
    if (values.includes(arg)) { i++; continue; }
    // These commands may have a message after the options. Never reinterpret
    // its words, or a request ID preceding them, as command help.
    if (freeText && !freeText.flags.includes(arg)) return false;
  }
  return false;
}

// Decide whether argv (after the node and script names) is a help request or an unknown command.
// Returns null when the command should run normally; otherwise { stream, code, text }.
// Only public CLI preflight recognizes the leading help flag of a message command.
export function resolveHelp(argv, { freeTextCommandHelp = false } = {}) {
  const [command, ...rest] = argv;
  if (command === undefined) return { stream: 'stdout', code: 0, text: shortHelp() };
  if (command === '--help' || command === '-h') return { stream: 'stdout', code: 0, text: shortHelp() };
  if (command === 'help') {
    const topic = rest.find(a => !a.startsWith('-'));
    if (topic) {
      const text = topic === 'submit' && !rest.includes('--all') ? submitShortHelp() : commandHelp(topic);
      if (!text) return unknown(topic, rest.includes('--json'));
      return { stream: 'stdout', code: 0, text };
    }
    return { stream: 'stdout', code: 0, text: rest.includes('--internal') ? internalHelp() : rest.includes('--all') ? fullHelp() : shortHelp() };
  }
  const definition = find(command);
  if (!definition) return unknown(command, rest.includes('--json'));
  if (wantsHelp(definition, rest, freeTextCommandHelp)) {
    const all = command === 'submit' && parsedCommandOptions(command, rest)?.unknown.includes('--all');
    const text = command === 'submit' && !all ? submitShortHelp() : commandHelp(command);
    return { stream: 'stdout', code: 0, text };
  }
  return null;
}

// Words that people try first, for things that Dalan does under another name.
const OTHER_NAMES = new Map([
  ['stop', `Dalan has no "stop". Use the command for what you want to stop:
  the trial:                    press Ctrl-C in the terminal where dalan try runs
  one job:                      dalan cancel REQUEST_ID
  taking new jobs, for a while: dalan pause --reason TEXT (60 minutes, or --for 2h)
  the installed service:        dalan service uninstall (your data is kept)`],
  ['uninstall', `Dalan has no "uninstall". To remove the installed service: dalan service uninstall (your data is kept)
To remove the dalan command itself afterwards: npm uninstall -g @tnunamak/dalan`],
]);

function unknown(name, json) {
  const other = OTHER_NAMES.get(name);
  if (other) return { stream: 'stderr', code: 1, text: json ? JSON.stringify({ error: `unknown command "${name}". ${other}`, kind: 'local' }) : `dalan: unknown command "${name}". ${other}\nRun 'dalan --help' for usage.` };
  const hint = suggest(name);
  if (json) return { stream: 'stderr', code: 1, text: JSON.stringify({ error: `unknown command "${name}"${hint ? `; did you mean "${hint}"?` : ''}`, kind: 'local' }) };
  return { stream: 'stderr', code: 1, text: `dalan: unknown command "${name}"${hint ? `. Did you mean "${hint}"?` : ''}\nRun 'dalan --help' for usage.` };
}
