# many-ai-usage

many-ai-usage is a Manifest V3 Chrome/Firefox extension that shows visible AI subscription usage in one browser-local dashboard.

## Privacy model

- Usage pages are read in the user's existing browser session.
- DOM parsing happens locally in the content script.
- Cookies, tokens, account identifiers, raw HTML, and usage data are not sent to a server or stored as raw data.
- The extension performs read-only page capture. It does not submit forms, send chats, or change provider settings.
- Host access is requested per registered usage-page origin.
- The extension starts with zero providers and makes no provider-page requests on first run.
- Only when the user confirms **Import starter pack** does the extension fetch the public starter configuration from the documented GitHub raw URL. It may contain reviewed taught selectors/fingerprints and sample letter-badge icon URLs, but never captured user data.

## Getting started

1. Open the options page.
2. Choose **Import starter pack ▸** to fetch seven starter providers (four include reviewed taught metrics), or add your own usage page.
3. Select a provider, press **Allow access**, and sign in to that service in the same browser.
4. If a value is not read, use **＋ Track this element** in the provider's settings. It opens the
   usage page; click the exact visible value there, then **Done and return**.

Values are read when you open a registered usage page or press a refresh button (**↻ Refresh all** in the popup).
Nothing is refreshed on a timer: **Shown as stale after** in a provider's settings only decides when a value is shown as stale
(once twice that time has passed).

The starter pack is data, not executable code:

`https://raw.githubusercontent.com/ishizakahiroshi/many-ai-usage/main/resources/starter.json`

### Starter-pack trust model

The opt-in URL intentionally follows this repository's live `main` branch so broken public-page
selectors can be repaired without waiting for a new extension package. Imports are limited to the
owner's fixed GitHub raw host, bounded by size/schema checks, restricted to HTTPS (or loopback HTTP
for a provider URL), and require every URL match to stay on that provider's origin. Starter changes
must be reviewed as public synthetic configuration in this repository; rollback is a revert of the
starter change. The pack and its sample icons never contain or receive a user's page HTML, identity,
credentials, or captured usage values.

See the [Japanese usage guide](https://ishizakahiroshi.com/articles/many-ai-usage/usage.html) for the practice page and service-by-service navigation recipes.

## Several accounts on one service (Firefox only)

A browser profile holds one session per site, so a dashboard that reads pages can only ever show
the account that is currently signed in. Firefox containers are the one mechanism that keeps two
sessions alive at once, so this feature is offered there and nowhere else. On Chrome the panel is
not shown: a second entry could only ever display a stale value, which is worse than not offering
it. Reading several accounts on Chrome would require storing each account's credentials, which
this extension deliberately does not do.

1. Enable containers when prompted (the `contextualIdentities` / `cookies` permissions are optional
   and requested only at that point).
2. Register the same usage page once per account with **Duplicate for another account**.
3. Give each entry an account name and assign it a different container.

Each entry then refreshes inside its own container, so every account stays current without any
switching. If you prefer to switch logins manually instead of using containers, **Teach the account
on this page** lets you point at the text that identifies each account. The extension stores a
text-free numeric DOM path plus a per-install salted hash; the identity text itself is used only for
that hash operation and is not stored or logged. A refresh writes only when the page matches.

## Development

```text
pnpm install
pnpm test
pnpm run typecheck
pnpm run build:chrome
pnpm run build:firefox
```

Load `dist/chrome` or `dist/firefox` as an unpacked extension after building.

The v0.1 MVP uses a one-click teach flow: choose the exact visible usage value on a provider page, then the extension stores a local selector and fingerprint and reads that value on later visits. Providers that have not been taught remain page tiles. The legacy heuristic detector remains as a regression-tested reference module but is not invoked by the v0.1 runtime, so it can never write an uncertain value.

## Privacy and license

See the [privacy policy](PRIVACY.md) for the local-only data handling details. This project is released under the [MIT License](LICENSE).
