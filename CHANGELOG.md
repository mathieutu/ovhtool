# Changelog

<a name="0.9.0"></a>
## 0.9.0 (2026-12-31)

### Added

- ✨ Mail — Change redirections, mailboxes, subscribers and auto-replies from the graph [[3353ce4](https://github.com/mathieutu/ovhtool/commit/3353ce43fa147871b8c701e7292569fd89f10a53)]
- ✨ Mail — Show activity, lists, auto-replies and a clearer drawing in the graph [[fada478](https://github.com/mathieutu/ovhtool/commit/fada478cff6f8a16de4d96456f512d9f73eb6dc1)]
- ✨ Mail — Browse addresses and follow redirections in a local web page [[155221c](https://github.com/mathieutu/ovhtool/commit/155221c345c4b6ac7d07b6c079b8f166dac50013)]

### Changed

- 🔧 Drop the leading &quot;./&quot; from the bin path [[63e60c3](https://github.com/mathieutu/ovhtool/commit/63e60c39cba8236de6e259a5806592aa18fb627b)]

### Fixed

- 🐛 Mail — Keep address suggestions on the address being typed [[7a3a7e1](https://github.com/mathieutu/ovhtool/commit/7a3a7e19545389854fdbe4568458b923f286cf6b)]
- 🐛 Mail — Fix the graph&#x27;s endless loading, lost figures and interrupted moves [[ec737e7](https://github.com/mathieutu/ovhtool/commit/ec737e762ecfe86505205440ac0cc89bfc1d97f6)]
- 🐛 API — Retry reads cut short by the network, and say what went wrong [[f68e4e1](https://github.com/mathieutu/ovhtool/commit/f68e4e146a5fdb3dd82eeae236ece58cee8ec93f)]

### Miscellaneous

- 📝 Mail — Document the graph page, its changes and its local server [[ec52ee5](https://github.com/mathieutu/ovhtool/commit/ec52ee5b3d8ba5f7e3d2eba7cd1f873b021666fe)]


<a name="0.8.0"></a>
## 0.8.0 (2026-12-30)

### Added

- ✨ Hosting — Manage web hostings: attached domains, SSL, FTP users, databases [[9744212](https://github.com/mathieutu/ovhtool/commit/974421200538d06332fda55793772c13b5c03463)]

### Fixed

- 🐛 DNS — Send --ttl as a number and reject invalid values [[5fd0505](https://github.com/mathieutu/ovhtool/commit/5fd05058c2c78df815f030102b79dfe90f8827f0)]
- 🐛 Fix multi-destination redirection creation and default target domain to the source&#x27;s [[3e63a01](https://github.com/mathieutu/ovhtool/commit/3e63a01703f7d993b4713dd874b6e845d3557002)]


<a name="0.7.0"></a>
## 0.7.0 (2026-09-30)

### Added

- ✨ Generate mail password, size select with units, offer password copy after creation [[0e86876](https://github.com/mathieutu/ovhtool/commit/0e86876bf0ed801876b4db42f8164b7d1216219c)]


<a name="0.6.0"></a>
## 0.6.0 (2026-09-18)

### Added

- ✨ Support multi-destination mail redirections and editing them [[86987e8](https://github.com/mathieutu/ovhtool/commit/86987e88f202dd99b29b09d3cc4f4a273392c907)]


<a name="0.5.0"></a>
## 0.5.0 (2026-09-13)

### Added

- ✨ Add Option/Alt+Backspace word delete to text inputs [[2762392](https://github.com/mathieutu/ovhtool/commit/27623927da554b2ef57b4a436f366d138cf106f7)]
- ✨ Add standard cursor navigation to every text input [[a6e82da](https://github.com/mathieutu/ovhtool/commit/a6e82da2ee8ecb2af1d0918382f4894a8a9ed809)]
- ✨ Support column:term syntax in every table filter [[518fe05](https://github.com/mathieutu/ovhtool/commit/518fe05d7a473782061af99368cc7aebb9b01e3c)]
- ✨ Merge mail accounts and redirections into one searchable screen [[58031a8](https://github.com/mathieutu/ovhtool/commit/58031a865b65ddf9d163ec7149b1128546b1c169)]

### Fixed

- 🐛 Exclude account from the domain picker&#x27;s default search, fix header bold [[cc2947b](https://github.com/mathieutu/ovhtool/commit/cc2947bd67bb9ef8c293843cfbcb9eb4974fb9d8)]
- 🐛 Treat &quot;:&quot;, &quot;.&quot;, &quot;-&quot; and &quot;@&quot; as word boundaries in text-input word navigation [[b00d599](https://github.com/mathieutu/ovhtool/commit/b00d599c3e4cc05d06876f0b17b249a1a6327925)]


<a name="0.4.0"></a>
## 0.4.0 (2026-09-03)

### Added

- ✨ Attach a monospace HTML/RTF flavor to clipboard copies [[9dbf804](https://github.com/mathieutu/ovhtool/commit/9dbf80402d2d2d256ab1dd77e1ebce7394e5f476)]
- ✨ Add visual borders to the interactive table [[bc8f187](https://github.com/mathieutu/ovhtool/commit/bc8f187c8972d1d9874397f9a46f85496bd4498f)]
- ✨ Hide domain picker duplicates for accounts not pinned in domain→account cache [[14ee15e](https://github.com/mathieutu/ovhtool/commit/14ee15e46df57723276e1c8ccd51337d03efb904)]

### Fixed

- 🐛 Break table sort ties on later columns instead of API response order [[943ba1e](https://github.com/mathieutu/ovhtool/commit/943ba1ed6dba57321f9ec7bb3cdf54583f702ba5)]
- 🐛 Reconcile add/edit/delete against OVH&#x27;s lagging listing endpoints [[4f515f2](https://github.com/mathieutu/ovhtool/commit/4f515f2dc74d42d27c02e5ed71176442d06a92cc)]


<a name="0.3.0"></a>
## 0.3.0 (2026-09-03)

### Added

- ✨ Filter the home menu by typing, like every other list (ADR-0013) [[4c9b04f](https://github.com/mathieutu/ovhtool/commit/4c9b04ff59545e1cb1659432eefe6e25e468acf8)]

### Changed

- 🎨 Distinguish home menu colors from services, rename labels [[7a38c45](https://github.com/mathieutu/ovhtool/commit/7a38c45061de7ae4a67418299e7be65eecb3439b)]

### Fixed

- 🐛 Force the process to exit once Ink unmounts, and disable HTTP keep-alive [[b2ceab4](https://github.com/mathieutu/ovhtool/commit/b2ceab405be6602cbca81e4e2a428c0480602107)]


<a name="0.2.0"></a>
## 0.2.0 (2026-09-03)

### Added

- ✨ Tolerate a redundant domain suffix in DNS/mail form fields [[7141cda](https://github.com/mathieutu/ovhtool/commit/7141cda4946b65275f46428a5a2da62a07a6641d)]
- ✨ Add a manual Ctrl+R refresh on every API-backed screen [[00d82b3](https://github.com/mathieutu/ovhtool/commit/00d82b339dc78163f8c10a23a5362fbf3004eb30)]

### Fixed

- 🐛 Reject a mistyped subcommand instead of silently pinning it as a domain [[cb8e038](https://github.com/mathieutu/ovhtool/commit/cb8e038ffade64c2abbd4dfb30d1c3c1fdf7c119)]
- 🐛 Reword OVH&#x27;s &quot;already being processed&quot; 409 into an actionable message [[c12965d](https://github.com/mathieutu/ovhtool/commit/c12965dfce5e3d1380448372430bc1593401a09a)]
- 🐛 Retry the read after a DNS/redirection mutation until it&#x27;s reflected [[e0b7da2](https://github.com/mathieutu/ovhtool/commit/e0b7da20bd0a7e473ae378ef76b1e8a68753c8d9)]
- 🐛 Fix background-revalidation &quot;jump&quot; on DNS/mail/redirection tables [[31e8ed1](https://github.com/mathieutu/ovhtool/commit/31e8ed1f6b4eab6a3f0aaaab8ad383fb8c2b344e)]


<a name="0.1.0"></a>
## 0.1.0 (2026-09-03)

### Added

- ✨ Add agent mode and CLI entry point [[6d8923a](https://github.com/mathieutu/ovhtool/commit/6d8923adf61ac6c4572dd674989c8a0490b49e68)]
- ✨ Add the Ink interactive layer [[c48855c](https://github.com/mathieutu/ovhtool/commit/c48855cd499f2b48a8e6c6e7171db2ebf08515a3)]
- ✨ Add DNS, mail and email-redirection commands [[4ee26ee](https://github.com/mathieutu/ovhtool/commit/4ee26ee0469e57fe048d15f5a1dda8899fbe7b5f)]
- ✨ Add core config, OVH client, account resolution and diff engine [[84990d5](https://github.com/mathieutu/ovhtool/commit/84990d52c3e006ef9b92f8fc531b717f8dd90049)]
- 🎉 Initial commit [[d63d5a8](https://github.com/mathieutu/ovhtool/commit/d63d5a8339294ed741c6d39c612edddce88682fa)]

### Miscellaneous

- 📝 Add contributing guide [[f811dce](https://github.com/mathieutu/ovhtool/commit/f811dcef85094fd1d94e6d29b4c89369b8d6d5c6)]
- 👷 Add CI workflow [[ecd3ab4](https://github.com/mathieutu/ovhtool/commit/ecd3ab426385b0d9b91c677aa50d9e97bcafaf06)]
- 📦 Prepare package.json for open-source publishing [[38a11a4](https://github.com/mathieutu/ovhtool/commit/38a11a46f4d137e3358fa06d2ce2ee22f221791d)]
- 📄 Add AGPL-3.0 license [[32a584a](https://github.com/mathieutu/ovhtool/commit/32a584ab3a92bfcbacb39d1f18dfcf655d50a783)]
- 📝 Document architecture decisions as ADRs [[479e3dd](https://github.com/mathieutu/ovhtool/commit/479e3dd1be05eb0975846634a5843b2304c30f2e)]
- 📝 Add README [[fee820d](https://github.com/mathieutu/ovhtool/commit/fee820dc4576017d68608574340ce59dc8e4414b)]


