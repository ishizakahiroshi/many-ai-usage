# Chrome Web Store listing draft

## Extension name

many-ai-usage

## Short description

See AI service usage in one browser-local dashboard without uploading your data.

## Detailed description

many-ai-usage reads the visible values that you choose on a registered usage page and brings several services into one small dashboard. Teach the values you need with “Track this element”; later visits read those same values locally.

Key features:

- Start empty, or explicitly fetch seven starter providers; four include reviewed taught metrics
- Open a dedicated picker tab and teach multiple visible usage values in one continuous session
- Rename or remove individual metrics and automatically associate nearby reset labels
- Re-find the value after page changes using a selector and fingerprint
- Show a Re-teach prompt after three consecutive read failures
- Keep un-taught pages as link tiles instead of guessing values

Privacy:

- No data is sent to an external server
- No cookies, tokens, page HTML, account identity text, or usage values are transmitted externally
- Usage capture is read-only

Permissions:

- `storage`: store settings, taught selectors, and local snapshots
- `tabs` / `scripting`: find registered pages and run the local reader
- Fixed GitHub raw host access: fetch the documented starter configuration and sample letter-badge icons only after the user confirms Import starter pack
- Optional host access: read only registered usage pages after the user grants access

Suggested category: Productivity

## Screenshot ideas

- `screenshot-dashboard.png`: dashboard with two taught provider values
- `screenshot-picker.png`: Track this element highlight with the value preview tooltip
- `screenshot-settings.png`: Re-teach needed card and the options page taught metric list

These images are synthetic-data screenshots generated from `docs/store/design_teach-mode-store-screens_2026-07-14.html`. They contain no real service UI, logos, or account information.

## Store listing URLs (fill in the developer console)

- Homepage: `https://github.com/ishizakahiroshi/many-ai-usage` (or `https://ishizakahiroshi.com/work.html?id=many-ai-usage`)
- Support: `https://ishizakahiroshi.com/articles/many-ai-usage/support.html`
- Privacy policy: publish `docs/privacy-policy.html` and paste that public URL (see submission notes)
- Usage guide: `https://ishizakahiroshi.com/articles/many-ai-usage/usage.html`

## Support operations (short)

- Chrome Web Store reviews are public ratings, not a bug tracker. Reply briefly and point users to Support URL / extension Report / GitHub Issues.
- Do not ask users to paste cookies, tokens, account emails, raw HTML, or real usage numbers.
