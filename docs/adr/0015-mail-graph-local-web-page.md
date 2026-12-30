# 0015 — Mail graph: a read-only local web page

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
  ADR-0004, this isn't an ambiguity error: nothing gets changed, and the
  answer is the same whichever account reads it.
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
- **Read-only, loopback only.** The page holds every address of every account:
  the server binds `127.0.0.1`, checks the `Host` header (against DNS
  rebinding) and `Origin` (so another site can't trigger a refresh), and has no
  route that changes anything at OVH. Changes stay in the CLI, behind its diff
  and confirmation (ADR-0003).

## Consequences

- Opening the page costs two OVH calls per mail account, one per redirection,
  mailing list and auto-reply, and five per domain (its four lists and its MX
  records), capped at 40 at a time per account: measured on 1,250 calls, that
  halved the time 20 took, while 80 only made each call slower. It uses the
  same table cache keys as the mail screen, so each fills in the other.
- Any program running on the machine can read the page while it is served.
- The page's own script isn't type-checked or unit tested.
