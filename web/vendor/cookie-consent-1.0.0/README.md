# 68publishers-cookie-consent 1.0.0

Unmodified files from the npm package `68publishers-cookie-consent@1.0.0` (MIT, see `LICENSE.md`). The landing page
serves them itself, so the CSP doesn't have to allow a public CDN.

The settings (texts, storages, layout) come from the consent tag in Google Tag Manager. That tag lists the locales the
script loads from `translations/`. It lists `en` only; add the file here before adding a locale there.

To update: copy the files of the new version to a new folder, then change `COOKIE_CONSENT_SCRIPT` in `src/http.ts`.
