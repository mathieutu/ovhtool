# 0015 — Mail graph: a local web page

## Status

Accepted

## Context

Redirections chain: `info@` goes to `team@`, which goes to three people, one
of them on another domain or another OVH account. A table of `from`/`to`
pairs, one domain at a time, doesn't answer "where does this mail end up?" or
"why does this person receive it, and who else does?". A drawing does, and a
wide one is hard to read and to click through in a terminal.

## Decision

- **`ovhtool mail graph` serves one page from a local `node:http` server** and
  opens the browser. No framework, no runtime dependency, no external asset:
  a single `src/web/mailGraph.html`.
- **The build copies that file into `dist/`** after `tsc`, the one addition to
  ADR-0012: `tsc` doesn't emit HTML, and a real HTML file is easier to edit
  than a page inside a TypeScript string.
- **The graph is computed by `src/commands/mailGraph.ts`**, pure and tested:
  kinds, final destinations, starting addresses, loops. The page draws, and
  derives the other recipients for the chosen address only: listed for every
  address, they would grow with the square of a mailing's size.
- **The drawing follows the mail of the chosen address**: all its ancestors and
  everything they feed, then all its descendants. Other sources of those
  descendants send other mail, so they aren't drawn: a busy mailbox would bring
  in dozens of unrelated addresses. A counter on each address tells how many
  links are left out, and shows them for that address only. In each column,
  what is on the path of the chosen address stands in one piece, even if more
  lines cross. Each address appears once, in columns following the mail, rather
  than as a tree that would repeat shared recipients.
- **Every account is loaded**, not just the domain's own, because chains cross
  them. One account or domain failing is a warning, not an error, and what was
  last known of it stays: otherwise chains would seem to stop short.
- **A domain several accounts can access is loaded once**, from the account in
  `domainCache` if there is one, else from the first that answers. Unlike
  ADR-0004, this isn't an ambiguity error: the
  answer is the same whichever account reads it. A change goes through the
  account the domain was read from, which its confirmation names.
- **The server starts before the contents are loaded.** Only the domain lists
  are read first (one call per account), so an unknown domain or refused
  credentials still fail in the terminal. The page opens on the table cache
  (ADR-0009) and asks again while `progress` is there, redrawing only what
  changed. Polling a loopback server was preferred to an event stream: simpler,
  and a missed update can't leave the page behind. Each domain is cached as
  soon as it is read, so stopping midway loses nothing.
- **Mailing lists, auto-replies and mailbox contents are secondary**: failing
  to read them is a warning, and never hides the domain's addresses. Only the
  fields shown are cached, so not the owners of lists.
- **Subscribers of a mailing list are edges too**: the question is who gets the
  mail. They are read one list at a time, since OVH's own count is often out of
  date. Moderation isn't taken into account.
- **MX records decide who handles a domain's mail**, not its presence at OVH.
  They are read through OVH's API, which matched the DNS on every domain
  checked. Redirections of a domain whose mail goes elsewhere aren't edges:
  following them would name recipients who get nothing. A domain without any MX
  isn't considered handled elsewhere.
- **An auto-reply with a copy address is an edge of the graph** while it is on:
  OVH then delivers the mail there instead of the mailbox.
- **It doesn't go through the human/agent dispatch** (ADR-0002): there is no
  Ink screen and no prompt, so it runs the same without a TTY. `--json` prints
  the graph and exits, never starting a server.
- **Loopback only.** The page holds every address of every account: the server
  binds `127.0.0.1`, checks the `Host` header (against DNS rebinding) and
  `Origin` (so another site can't trigger anything).
- **The page can change things** (it was read-only at first). Finding out in the
  drawing that a redirection is wrong, then going to the terminal to fix it, lost
  the very context the page gives. It changes redirections, mailboxes,
  subscribers and auto-replies, through `src/commands/mailChange.ts`.
- **Changes need a secret token** on top of these checks. `Host` and `Origin`
  stop other sites, not other programs of the machine, which can send whatever
  headers they like. The token is drawn at each start and only given in the
  fragment of the link the CLI opens and prints: were it in the page itself,
  whoever can ask for the page would have it. The page takes it off the address
  bar, keeps it for its tab, and sends it in a header.
- **ADR-0003 applies, one change at a time**: read, form, diff, confirmation,
  then apply. No batch of pending changes, which would be reviewed less well and
  go out of date. Deleting a mailbox requires its address to be typed again, which
  the server checks too. There is no agent equivalent for subscribers and
  auto-replies yet (ADR-0002): they can only be changed from the page.
- **A change says what is wanted in the end** (these recipients, this message),
  and the server works out the calls. It never relies on the graph, which can be
  out of date, holds no ids and only normalized addresses: the address is read
  from OVH when the form opens, for the diff, and right before applying. Each
  read has a fingerprint, and a different one stops everything.
- **Additions go before removals**, so that failing halfway leaves mail reaching
  too many people rather than nobody. Nothing is rolled back: the page tells what
  went through, what failed and what wasn't tried, and trying again starts from
  what OVH holds by then. A write OVH didn't answer properly (connection lost, 5xx)
  is told as such, since it may have been applied; once accepted, a step counts
  as done even if looking at its result fails.
- **A local copy is a redirection to itself**, as OVH does it: it has its own
  checkbox, and never shows among the recipients.
- **Changing where an auto-reply delivers the mail deletes it and creates it
  again**: OVH's `PUT` only takes its text and dates. The confirmation says so.
- **Passwords travel apart from the change**, only with the request that applies
  it, so that they can't end up in a diff, the graph or the cache.
- **Only the domain changed is loaded again**, and saved to the table cache. A
  load already under way can't bring back what it read before the change.

## Consequences

- Opening the page costs two OVH calls per mail account, one per redirection,
  mailing list and auto-reply, and five per domain (its four lists and its MX
  records), capped at 40 at a time per account: measured on 1,250 calls, that
  halved the time 20 took, while 80 only made each call slower. It uses the
  same table cache keys as the mail screen, so each fills in the other.
- Any program running on the machine can read the page while it is served, but not
  change anything. One running as the same user could get the token, but it can
  already read the credentials in `~/.ovhtool/config.json`. Opening the browser
  also shows the link, for a moment, in the list of running processes.
- `applyRedirectionChanges`, used by the terminal screen, still removes before it
  adds.
- The page's own script isn't type-checked or unit tested.
