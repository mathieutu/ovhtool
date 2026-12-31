# ovhtool

Local CLI to manage DNS zones, mail accounts, email redirections and web
hostings across several OVH accounts (personal + clients), without going through the web
dashboard.

Usable both from a terminal (human, with prompts and confirmations) and by a
scripted agent (`--json`, standardized exit codes, no blocking prompt as long
as all required flags are provided).

## Installation

```bash
npm install -g ovhtool
```

or, without installing anything, run it directly via `npx`:

```bash
npx ovhtool <command>
```

### Contributing / running from source

```bash
yarn install
yarn build
yarn link
```

`ovhtool` is then available globally, built from your local checkout instead
of the published package. `yarn install` runs the build automatically (via
the `prepare` script); rerun `yarn build` after pulling changes.

> **Note**: the interactive layer is built with [Ink](https://github.com/vadimdemedes/ink)
> (React for CLIs), which requires JSX — a real TypeScript build (`tsc`,
> `yarn build` → `dist/`) is needed to run the CLI. The pure business logic
> (`src/config.ts`, `src/diff.ts`, `src/accountResolver.ts`,
> `src/commands/*.ts`, `src/agentActions.ts`) has no JSX and stays plain
> `.ts`, executed natively by Node with no build step — that's what
> `yarn test` runs directly, with no `yarn build` prerequisite. See
> [ADR-0012](docs/adr/0012-build-tooling-split.md) for why the build is
> split this way.

Requirement: Node.js ≥ 23 (native TypeScript execution of the pure/test
layer; the built CLI itself only needs a modern Node, but the toolchain is
pinned to what the rest of the project uses).

During development, without `yarn link`:

```bash
yarn ovhtool <command>   # builds then runs
# or, after a build:
node ./dist/bin/ovhtool.js <command>
```

> **Note**: `yarn dev` runs `tsx bin/ovhtool.ts` directly (no watch mode —
> `tsx watch`'s built-in "press Return to restart" is unconditionally
> triggered by *any* stdin byte, not just Enter, which fights with the
> interactive Ink app reading its own keystrokes and restarts the whole app
> back to the home screen on every keypress). Restart manually after each
> change, or use a full `yarn build && node ./dist/bin/ovhtool.js`.

## Getting API keys (`ovhtool auth setup`)

```bash
ovhtool auth setup --account perso
```

In interactive mode, the command:

1. opens the OVH application-creation page matching the endpoint (`ovh-eu`
   by default, see `--endpoint`) — only for the very first profile; later it
   stays one keypress away (`Ctrl+O`);
2. asks (masked input) for the Application Key / Secret once the application
   has been created on OVH — skipped when the profile already exists: its
   application is reused and only a new `consumerKey` is issued (this is how
   to grant a profile a newly added scope);
3. requests a `consumerKey` scoped only to `/domain/*`, `/email/*` and
   `/hosting/*` (read/write) — never a broader access than necessary;
4. opens the validation page returned by OVH and waits for a confirmation
   (Enter) before saving;
5. saves the profile (`endpoint`, `appKey`, `appSecret`, `consumerKey`) into
   the local config.

In agent mode (`--json` or no TTY), `--app-key` and `--app-secret` are
required for a new profile (no browser, no prompt) — an existing one reuses its own; the OVH validation link is simply
printed/returned, to be validated manually once:

```bash
ovhtool auth setup --account client-x --app-key XXX --app-secret YYY --json
```

## Interactive mode

The whole interactive layer is built with [Ink](https://github.com/vadimdemedes/ink)
(React for the terminal) as a single persistent, dashboard-style app — not a
sequence of blocking prompts. Every group (`ovhtool dns`, `mail`,
`mail-redirect`, `hosting`, `accounts`) opens directly on a live, filterable table of
its data, with add/edit/delete as contextual actions on the selected row.
Running `ovhtool` with no arguments at all opens a home screen to pick a
service; the account/zone context can be switched at any time without
restarting. Any argument or flag already given on the command line is
honored, used as a shortcut straight to the relevant action.

The domain always comes first on the command line: `ovhtool <domain>` pins
that domain for the whole session and opens the home screen — DNS, Mail and
Redirections all default to it (no domain prompt in any of them) until
forgotten (`Escape` at the home screen). Hosting is the one exception: a
hosting isn't a domain, so a pinned domain only narrows the picker to the
hostings it's attached to (see below). Add a service name to jump straight
into it:
`ovhtool bar.fr dns` opens the DNS dashboard directly, already scoped to
`bar.fr`. Creating or updating a local profile lives in `ovhtool accounts`
(`Ctrl+N` on the accounts table) rather than a separate top-level menu; the
`ovhtool auth`/`ovhtool auth setup` commands are still there for scripting
and open that same panel directly.

See [docs/adr](docs/adr) for the design decisions behind the interaction
model — keybindings and navigation ([ADR-0005](docs/adr/0005-single-render-tree-flat-navigation.md),
[ADR-0006](docs/adr/0006-permanent-filter-keyboard-grammar.md)), the
domain-first CLI syntax ([ADR-0007](docs/adr/0007-domain-first-cli-pinned-domain.md)),
the diff/confirmation panel ([ADR-0003](docs/adr/0003-diff-confirm-apply-safety-pattern.md)),
and the Markdown clipboard export ([ADR-0011](docs/adr/0011-markdown-export-not-tsv.md),
`Ctrl+Y` in the table, or `--copy` / piped-non-TTY output — see below).

Agent mode (`--json` or no TTY) never prompts: every value must be passed
explicitly, or the command fails with a validation error (exit code `2`).

Non-interactive escape hatches, for scripting or piping, on every `list`
command:

- `--search <term>` — pre-fills the interactive filter; in `--json` or piped
  (non-TTY) output, filters client-side instead (case-insensitive substring,
  on top of any server-side filter like `--type`/`--from`).
- `--copy` — copies the (filtered) table to the clipboard **as a Markdown
  table** and exits immediately, without opening the interactive view. Uses
  the OS's own clipboard tool (`pbcopy` on macOS, `clip` on Windows,
  `xclip`/`xsel`/`wl-copy` on Linux) — no extra dependency.

```bash
ovhtool dns list bar.fr --search vercel --json
ovhtool mail list bar.fr --copy
```

The full domain in the DNS table (e.g. `www.bar.fr`) is also a clickable
terminal hyperlink (cmd/ctrl-click in most terminals) pointing at
`https://<domain>`.

## Command examples

### DNS

```bash
# Human
ovhtool dns list bar.fr
ovhtool dns add bar.fr --subdomain www --value 1.2.3.4        # opens the add panel, asks for the type
ovhtool dns update bar.fr --id 123456 --ttl 300
ovhtool dns delete bar.fr --id 123456

# Agent
ovhtool dns list bar.fr --type A --json
ovhtool dns add bar.fr --subdomain www --value 1.2.3.4 --type A --ttl 300 --yes --json
ovhtool dns delete bar.fr --id 123456 --dry-run --json
```

### Mail

```bash
ovhtool mail list bar.fr
ovhtool mail create bar.fr --account-name contact --size 5000   # asks for the password
echo "S3cr3t!" | ovhtool mail create bar.fr --account-name contact --password-stdin --yes --json
ovhtool mail passwd bar.fr --account-name contact
ovhtool mail delete bar.fr --account-name contact --yes
```

### Email redirections

```bash
ovhtool mail-redirect list bar.fr
ovhtool mail-redirect add bar.fr --from contact@bar.fr --to perso@elsewhere.fr
ovhtool mail-redirect list bar.fr --from contact@bar.fr --json   # to get the id
ovhtool mail-redirect remove bar.fr --id abcdef1234567890 --yes
```

### Mail graph (web page)

```bash
ovhtool mail graph                    # every mail domain of every account
ovhtool mail graph bar.fr             # same, opened on that domain
ovhtool mail graph --account client-x --port 4000 --no-open
ovhtool mail graph bar.fr --json      # print the graph and exit
```

Where does the mail sent to `info@` end up? Why does this person receive it, and
who else does? This page answers by drawing the redirections, across domains and
accounts, and lets you fix them on the spot.

![The mail graph page: addresses by domain on the left, and on the right the chosen one with everything its mail goes through](docs/images/mail-graph.png)

#### Finding an address

The left side lists every address by domain, with sorting, search and filters by
account, domain and type (a domain several accounts can access shows under each
of them). The type filters add up: none chosen shows everything.

| Type | What it is |
|---|---|
| Mailbox | A mail account, which may also redirect its mail |
| Redirection only | Nothing is stored there |
| Mailing list | Passes its mail on to its subscribers |
| Auto-reply only | Only answers |
| External | Its mail isn't handled by the loaded accounts |
| Not found | Its domain knows nothing by that name |
| Bypassed | Set up at OVH, but its domain's mail goes elsewhere |

- Mailboxes show their last activity (sortable, with an "Inactive" filter),
  what they contain and their auto-reply. OVH calls a mailbox inactive after
  more than a year without activity. "None known" doesn't prove it was never
  used, and the contents can have been measured long ago: the date is shown.
  OVH gives no creation date for an address, and nothing on the use of a
  redirection.
- An arrow next to an address tells its auto-reply is on; choosing the address
  shows the message. The "With auto-reply" filter lists them all.

#### Reading the drawing

Choosing an address draws everything its mail goes through: up to the addresses
the chains start from, down to the ones it finally reaches, and the other
recipients of the same mail (also listed as "Also received by"). Loops are
flagged. Click any address in the drawing to follow it from there.

- Other mail these addresses get is only counted: click the "+5" of an address
  to show its other sources.
- Drag the drawing to move it, zoom with Ctrl or Cmd and the wheel, a pinch or
  its buttons, and give it the full window if needed (Esc to leave).
- The subscribers of a mailing list are drawn as redirections from it, whether
  or not the list is moderated. So is, while it is on, an auto-reply passing the
  mail on to another address.
- When the MX records of a domain point elsewhere (Google, for instance), the
  page says so. What is still set up at OVH for it is bypassed: chains stop
  there, and the redirections without effect are listed apart. Addresses OVH
  doesn't know there are external rather than not found.
- Only OVH's `/email/domain` is read: a mailbox in another OVH offer (Exchange,
  Email Pro) shows as "not found".

#### Changing an address

`Edit`, on the chosen address, offers what applies to it: nothing for an external
one, and only what is already there for a bypassed one.

| What | Possible changes |
|---|---|
| Redirections | Add and remove recipients, choose whether the mailbox keeps a copy |
| Mailbox | Create, delete, change its password |
| Mailing list | Add and remove subscribers |
| Auto-reply | Create, change, delete |

`New address` starts from a name OVH doesn't know yet. An existing address can't
be renamed: OVH doesn't allow it.

<img src="docs/images/mail-graph-edit.png" width="620" alt="The confirmation: what will be added and removed, and a warning about a recipient that doesn't exist">

- One change at a time: the address is read again from OVH, the page shows the
  exact diff with what it implies (a loop, an unknown recipient, mail that would
  be lost), and nothing is sent before `Apply`. If the address has changed at
  OVH in the meantime, nothing is sent either, and the page says so. Deleting a
  mailbox erases its messages: its address has to be typed again.
- Known addresses are suggested while typing recipients, subscribers or the
  address an auto-reply passes mail on to: arrows and Enter, or a click. Without
  choosing one, Enter keeps what was typed.
- When a change takes several calls and one fails, the page tells which ones went
  through. Recipients are added before others are removed, so that no mail is
  lost in between.

#### How it works

The command starts a small web server on your machine and opens your browser on
it. There is no framework, no CDN and nothing to install: Node's own `node:http`
serves a single hand-written HTML file, with its CSS and JavaScript inside.

```
browser  <-- http://127.0.0.1 -->  ovhtool  <-- HTTPS -->  OVH API
 (page)                       (keys, graph, changes)
```

- **The page never talks to OVH, nor gets your API keys**: it only asks the local
  server, which makes the calls.
- **The server listens on `127.0.0.1` only**, so other machines can't reach it, and
  refuses requests coming from other sites. It stops with `Ctrl+C`.
- **The link printed in the terminal holds a secret token that allows changes**,
  drawn at each start and valid until `Ctrl+C`: don't share it. Opened without it,
  the page only reads.
- The page opens at once and fills in as OVH answers, domain by domain. What was
  read last time is shown meanwhile (see `tableCache` below); `--json` waits
  for the complete, fresh graph instead. `Refresh` reads everything again.
- Every account is loaded by default, since a chain can go from one to
  another; with `--account`, the other accounts' domains count as external.

| File | Role |
|---|---|
| [`src/web/mailGraphServer.ts`](src/web/mailGraphServer.ts) | The server: routes, token and other checks |
| [`src/web/mailGraph.html`](src/web/mailGraph.html) | The page, drawing included |
| [`src/commands/mailGraph.ts`](src/commands/mailGraph.ts) | Reads OVH and computes the graph |
| [`src/commands/mailChange.ts`](src/commands/mailChange.ts) | Prepares, checks and applies the changes |

See [ADR-0015](docs/adr/0015-mail-graph-local-web-page.md) for the reasons behind
these choices.

### Hosting

Web hostings (OVH shared hosting, `/hosting/web`): attached domains and their
SSL certificates, FTP/SSH users and databases. A hosting is identified by its `serviceName`
(`cluster023.hosting.ovh.net`), which stands where a domain does in the other
groups: the account managing it is resolved (and cached) the same way.

Interactively, `ovhtool hosting` lists every hosting of every account;
Enter opens one as a dashboard with three tabs (Domains / FTP / Databases,
switched with Tab / Shift+Tab). `ovhtool bar.fr hosting` only offers the
hostings `bar.fr` is attached to, and opens it directly when there is just
one.

```bash
# Human
ovhtool hosting                                  # every hosting, all accounts
ovhtool bar.fr hosting                           # only those bar.fr is attached to
ovhtool hosting cluster023.hosting.ovh.net       # straight into one hosting

# Agent
ovhtool hosting list --json                      # add --domain bar.fr to narrow it
ovhtool hosting domain-list cluster023.hosting.ovh.net --json
ovhtool hosting domain-add cluster023.hosting.ovh.net --domain www.bar.fr --path www --ssl --dry-run --json
ovhtool hosting domain-update cluster023.hosting.ovh.net --domain www.bar.fr --cdn --yes --json
ovhtool hosting domain-remove cluster023.hosting.ovh.net --domain www.bar.fr --yes --json
ovhtool hosting ssl-status cluster023.hosting.ovh.net --domain www.bar.fr --json
ovhtool hosting ssl-create cluster023.hosting.ovh.net --domain www.bar.fr --dry-run --json
ovhtool hosting ssl-regenerate cluster023.hosting.ovh.net --domain www.bar.fr --dry-run --json
ovhtool hosting ftp-list cluster023.hosting.ovh.net --json
echo "S3cr3t!" | ovhtool hosting ftp-create cluster023.hosting.ovh.net --login deploy --home www --ssh sftponly --password-stdin --yes --json
ovhtool hosting ftp-passwd cluster023.hosting.ovh.net --login deploy --password-stdin --yes --json < pw.txt
ovhtool hosting ftp-delete cluster023.hosting.ovh.net --login deploy --yes --json
ovhtool hosting db-list cluster023.hosting.ovh.net --json
echo "S3cr3t!" | ovhtool hosting db-create cluster023.hosting.ovh.net --user appuser --type mysql --password-stdin --yes --json
ovhtool hosting db-passwd cluster023.hosting.ovh.net --name appdb123 --password-stdin --yes --json < pw.txt
ovhtool hosting db-delete cluster023.hosting.ovh.net --name appdb123 --dry-run --json
```

- Creating or changing these starts an OVH task (an SSL issuance can take
  minutes). Commands **wait for it to finish** by default; `--no-wait`
  returns as soon as OVH accepts the change, with its task id in the result.
  A cancelled task is an error; a change still running when the wait runs out
  is reported as such (`waited: false` in the result), not as done.
- **DNS zone**: attaching, changing or detaching a domain can also make OVH
  update its DNS zone, when OVH manages it. `--no-dns` leaves the zone alone.
- **SSL** (`--ssl`) is issued by Let's Encrypt and fails unless the domain's
  DNS already points at the hosting: the diff warns about it. OVH's tasks
  carry no error message, so a cancelled one points at the control panel.
- **SSL certificate**: `ssl-status` shows the certificate `--ssl` led to (or
  `null`), and OVH's own check of the domain's DNS. `ssl-create` requests a
  free one when there is none, `ssl-regenerate` renews an existing one.
  For a paid certificate, `ssl-status` also shows the authority's validation
  report. Interactively, all three are `Ctrl+S` on a domain.
- What a change implies beyond its diff (DNS, SSL) is listed in `warnings` in
  `--json` output.
- **Passwords** behave like a mail account's: generated (and editable) in the
  interactive forms, offered for copy once, never shown in a diff,
  `--password-stdin` in agent mode.
- **Deleting a database** is irreversible: interactively you type its name
  back to confirm. In agent mode the usual `--dry-run` then `--yes` applies.
- `db-create` reads what the offer allows from OVH: `--type` picks the engine
  (default `mysql`), `--capability` the kind of database it's created under
  (default: the first one offering that engine), and `--db-version`/`--quota`
  are optional.
- **Profiles created before hosting support** need `ovhtool auth setup
  --account <name>` again (their key is scoped to `/domain/*` and `/email/*`
  only); until then hosting commands fail with a message saying so. `hosting
  list` skips such an account, with a warning on stderr, as long as another
  one can be listed.
- **OVH's free 100 MB hosting** can't be activated from here: it isn't part of
  `/hosting/web` but a (free) order placed on the domain, and ovhtool has no
  access to `/order/*`. Activate it from the OVH control panel first.
  That offer only takes its own domain and the `www` of it, which can't be
  detached: attaching any other subdomain needs a paid hosting. OVH's refusal
  is shown as it words it, and `--dry-run` can't predict it.

### Accounts (local profiles)

```bash
ovhtool accounts list
ovhtool accounts set-default perso
ovhtool accounts whoami bar.fr      # queries the API, caches it if a single candidate is found
ovhtool accounts forget bar.fr      # useful after a domain transfer
ovhtool accounts remove client-x
```

## Human mode vs agent mode

- **Automatic detection**: TTY present (stdin + stdout) and no `--json` →
  human mode (the interactive Ink app). Otherwise → agent mode (everything
  must be driven by flags, JSON output with `--json`) — see
  [ADR-0002](docs/adr/0002-agent-vs-human-mode-dispatch.md). `mail graph` is the
  exception: it serves its page with or without a TTY, unless `--json` is given.
- **`--json`** switches every output, success and errors alike, to structured
  JSON. Error format: `{ "error": { "code": "...", "message": "..." } }`.
- **Exit codes**: `0` success, `1` OVH API error (never a raw stack trace),
  `2` usage/validation error (missing flag, invalid value, ambiguous account,
  confirmation required in agent mode without `--yes`/`--dry-run`, etc.).
- No action command (`add`/`create`/`update`/`delete`/`passwd`) blocks on a
  prompt as long as all required flags are provided. Only `auth setup` stays
  interactive by nature (unless `--app-key`/`--app-secret` are provided).

## Diff confirmation

Every `add`/`create`/`update`/`delete`/`passwd` command first computes a diff
(before → after state) of the planned action:

- **Human, without `--yes`**: the diff is displayed, a `y/N` confirmation is
  requested before applying.
- **`--yes`** (human or agent): applied directly, the resulting diff is
  returned in the output.
- **`--dry-run`**: the diff is displayed, never applied. Combined with
  `--yes`, this is an explicit validation error (code `2`).
- An `update` that changes no field is a no-op: nothing is applied, no
  confirmation is requested.
- In the `mail graph` page, the diff always comes before an `Apply` button.

A mail account password never appears in a diff, nor as a plaintext CLI
argument: masked input by default (human), `--password-stdin` in agent mode
(like `docker login --password-stdin`).

## Recommended workflow for scripts and agents

Every mutating command (`update`/`delete`/`remove`/`passwd`) is self-describing
about this via its own `--help` (`ovhtool mail-redirect remove --help`, etc.),
but the shape is always the same, three steps, no exceptions:

1. **Find** the target with the matching `list` subcommand and `--search`
   (or a server-side filter like `--from`/`--type`), plus `--json` to get
   structured output including the `id`/`accountName` you'll need next.
2. **Preview** the exact change with `--dry-run` — this never calls the OVH
   API to mutate anything, only to compute the before/after diff. Safe to
   run as many times as needed.
3. **Apply**, only once the diff looks right, by re-running the same command
   with `--yes` instead of `--dry-run`.

```bash
# 1) find: which redirection sends mail to someone, under a given alias?
ovhtool mail-redirect list bar.fr --from contact@bar.fr --json
# → [{ "id": "abcdef1234567890", "from": "contact@bar.fr", "to": "someone@bar.fr" }]

# 2) preview: never mutates anything
ovhtool mail-redirect remove bar.fr --id abcdef1234567890 --dry-run --json
# → { "applied": false, "diff": { "action": "delete", "changes": [...] } }

# 3) apply, only after reviewing the diff above
ovhtool mail-redirect remove bar.fr --id abcdef1234567890 --yes --json
```

Skipping straight to step 3 without `--yes`/`--dry-run` fails loudly instead
of guessing: `{"error":{"code":"confirmation_required","message":"..."}}`
(exit code `2`), naming both flags again right there.

## Multi-account management

The local config lives by default in `~/.ovhtool/config.json` (overridable
via `OVHTOOL_CONFIG`), with a `domainCache` that remembers which profile
manages which domain:

```json
{
  "default": "perso",
  "profiles": {
    "perso": { "endpoint": "ovh-eu", "appKey": "...", "appSecret": "...", "consumerKey": "..." },
    "client-x": { "endpoint": "ovh-eu", "appKey": "...", "appSecret": "...", "consumerKey": "..." }
  },
  "domainCache": { "bar.fr": "client-x" },
  "tableCache": {
    "dns:client-x:bar.fr": { "data": [/* ... */], "fetchedAt": "2024-01-01T00:00:00.000Z" }
  }
}
```

`tableCache` holds the last DNS/mail/redirections/hosting list fetched per
account+domain (or hosting tab) in the interactive layer and by `mail graph`,
which adds what else it reads of each mail domain (space used, auto-replies,
subscribers, MX records): opening a dashboard shows it immediately (a small
"actualisation…" indicator in the footer) while a fresh copy loads in the
background, instead of a blank screen on every visit for a zone with many
records. `Ctrl+X` on the `accounts` screen clears it (never touches profiles or
`domainCache`).

Resolving which account to use for a command on a domain, if `--account` is
not provided:

1. `domainCache` — if the domain is listed there, that profile is used.
2. Otherwise, every known profile is probed to find out which one has access
   to the domain (the same logic is reused by `accounts whoami`).
   - A single candidate → used silently and cached (human and agent).
   - Several candidates or none → human: selection prompt then caching;
     agent/`--json`: validation error (code `2`) listing the candidates found.

## Security

- The config file is saved with restrictive permissions (`0600`); the parent
  directory with `0700`.
- Least-privilege principle: the `consumerKey` generated by `auth setup` is
  only scoped to `GET/POST/PUT/DELETE` on `/domain/*`, `/email/*` and
  `/hosting/*`.
- The OVH `consumerKey` is **revocable independently** of the
  `appKey`/`appSecret` from the OVH customer panel ("Manage my
  applications"), without affecting other profiles. If you have any doubt
  about a profile (leak, compromised machine, etc.): revoke its
  `consumerKey` in the OVH customer panel, then rerun
  `ovhtool auth setup --account <that-profile>` to generate a new one — other
  profiles are unaffected.
- No mail account, FTP user or database password is ever passed as a
  plaintext CLI argument; use the masked prompt (human) or `--password-stdin`
  (agent).

## Code organization

| File | Role |
| --- | --- |
| [`src/config.ts`](src/config.ts) | Profiles + `domainCache`, reading/writing the local config file |
| [`src/ovhClient.ts`](src/ovhClient.ts) | Generic OVH API call, normalized errors, reads tried again when the network fails |
| [`src/diff.ts`](src/diff.ts) | Diff computation (create/update/delete), unit tested |
| [`src/accountResolver.ts`](src/accountResolver.ts) | Resolves which account to use for a domain, unit tested |
| [`src/commands/*.ts`](src/commands) | One file per functional domain (`dns`, `mail`, `mailRedirect`, `mailGraph` and its `mailExtras`, `mailChange` for the changes made from its page, `hosting` and its `hostingSsl`/`hostingFtp`/`hostingDatabase`, `accounts`, `auth`): pure logic, typed data/errors, no direct `console` access |
| [`src/clipboard.ts`](src/clipboard.ts) | Cross-platform clipboard copy, shelling out to the OS's own tool |
| [`src/agentActions.ts`](src/agentActions.ts) | Agent-mode orchestration: flag-driven, never prompts, no Ink/React involvement |
| [`src/web/*`](src/web) | The `mail graph` page and the local server behind it |
| [`src/ink/*`](src/ink) | The interactive Ink app — see [docs/adr](docs/adr) for its design decisions |
| [`src/cli.ts`](src/cli.ts) | `commander` wiring, dispatches to `agentActions.ts` or mounts the Ink app depending on mode |
| [`bin/ovhtool.ts`](bin/ovhtool.ts) | Entry point (shebang) |

## Architecture decisions

Significant design decisions (and why they were made) are recorded in
[docs/adr](docs/adr) as short Architecture Decision Records — the safety
pattern for mutations, the domain-first CLI syntax, why there's no
third-party Ink UI library, and so on.

## Tests

```bash
yarn test        # native, no build required
yarn typecheck
```

Unit tests targeted at pure, risk-prone logic (`node:test`): diff computation,
multi-profile account resolution, flag/DNS-type/TTL validation, row filtering,
Markdown table formatting, local profile and cache management. No full OVH
API mocks: a few tests script the handful of answers they need, and those of the changes made from the
mail graph run on [a small stand-in](test/fakeOvh.ts) for `/email/domain`. No integration tests against
the real API, and no tests of the Ink components or of the page's script (verified manually/interactively
instead).

## Out of scope (V1)

- The web page of `mail graph` doesn't create, delete or set up mailing lists:
  only their subscribers can be changed.
- No integration tests, no full OVH API mock.
- No domain/URL redirection (`/domain/zone/{zone}/redirection`) — only email
  redirection is in scope.
- Hosting covers shared web hosting (`/hosting/web`) only — attached domains
  and their free SSL certificates, FTP/SSH users and databases. No CRON jobs,
  environment variables, runtimes or PHP version, imported or deleted
  certificates, CDN flush, logs or statistics, no ordering of a hosting, and
  no other OVH product (VPS, dedicated servers, Public Cloud, Private SQL).

## Contributing

Issues and pull requests are welcome. For anything beyond a small fix,
please open an issue to discuss the change before submitting a new feature
PR — see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

ovhtool is open-source software licensed under the
[GNU Affero General Public License v3.0](LICENSE). If you run a modified
version as a network service, you must make your modified source available
to its users — see the license text for the exact terms.
