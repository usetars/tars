# Tars landing site

The one-page site for Tars: what it is, and a button that downloads the latest
macOS build from this repository's GitHub releases.

## Run it

```bash
cd landing
npm install
npm run dev        # next dev, http://localhost:3000
npm run preview    # the Worker itself, in workerd, http://localhost:8787
```

## What it is made of

- **Pages.** One page (`src/app/page.tsx`), its 404 (`src/app/not-found.tsx`), the privacy policy and the terms (`src/app/privacy/`, `src/app/terms/`), `robots.txt` and `sitemap.xml` (`src/app/robots.ts`, `src/app/sitemap.ts`), and the picture link previews show (`src/app/opengraph-image.png`).
- **The privacy policy and the terms.** `src/content/privacy.md` and `src/content/terms.md` are Cooper Labs's documents, word for word, and the pages show them through `src/lib/markdown.tsx`, which reads only the markdown they use. A new version of either replaces its file, with its new date on its second line.
- **Design.** The design is `design/landing.pen` at the repository root: the page, the 404, the privacy and terms pages, and the preview picture. Draw a change there first.
- **Fonts.** Roboto Condensed, Roboto Mono and Instrument Serif are self-hosted through `next/font`, so the page makes no request to Google.
- **The picture under the hero.** `src/assets/dashboard.png` is a capture of the real app: a sandbox Tars running four real Claude Code sessions on one project. The model's answers were scripted for the capture.
- **`/api/download`** resolves the latest release of `usetars/tars` at request time and redirects to its macOS dmg, or to the releases page.
- **The download counter.** `/api/stats` and the counter under the hero read GitHub's own `download_count` for the `.dmg` of every release (`src/lib/downloads.ts`), cached an hour by the server. The zip and `latest-mac.yml` are left out: installed apps fetch them to update. Nothing about a download is stored, and the counter stays hidden when GitHub does not answer.
- **No analytics.** The page loads no measuring script.

## Deploy

The site is the Cloudflare Worker `tars-landing`, served at `https://tars.cloud`. [OpenNext](https://opennext.js.org/cloudflare) (`@opennextjs/cloudflare`) runs the real `next build`, then turns its output into a Worker: `.open-next/worker.js` and the files it serves, `.open-next/assets`.

- **What it needs.** `wrangler.jsonc` says it all: the name, the compatibility date and flags, one binding (`ASSETS`, the static files), one variable (`SITE_URL`), the custom domain `tars.cloud` (its zone must be in the account) and no workers.dev address. No secret, no R2, KV, D1 or Durable Object: every page is rendered by `next build` and served from the static files (`open-next.config.ts`), and only `/api/download` and `/api/stats` run on each request.
- **The address.** The domain is written in two lines of `wrangler.jsonc`, changed together: the variable `SITE_URL`, which the build reads too (`next.config.ts`), since the pages, `robots.txt`, the sitemap and the preview picture's URL are rendered at build time; and the custom domain in `routes`, where wrangler reads no variable. Change both, then build again.
- **GitHub.** The two API routes ask `api.github.com` with a User-Agent, without which GitHub refuses them, and Cloudflare keeps a good answer an hour (`GITHUB_API_INIT` in `src/lib/downloads.ts`). When GitHub does not answer, the button leads to the releases page and the counter stays hidden.
- **No logs.** Workers Logs are off: the privacy policy says the site keeps no log of who downloads.

Deploy, with an API token that can edit Workers scripts and routes on the account (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`):

```bash
cd landing
npm ci
npm run deploy     # opennextjs-cloudflare build, then deploy
```

Or build what a deploy would upload, without sending anything, and look at it first:

```bash
npm run bundle     # the Worker's modules in .open-next/bundle, its files in .open-next/assets
```

`npm run bundle` copies the pages `next build` rendered into the static files (`opennextjs-cloudflare populateCache local`, a local copy into `.open-next/assets/cdn-cgi/_next_cache`), as `deploy` and `preview` do by themselves. Without them, the Worker renders each page on every request, and `/privacy` and `/terms` fail: they read `src/content/` from the disk, which a Worker does not have.

Then check the live site: `/`, `/privacy`, `/terms` and an unknown path (its 404) answer with the pages, `/api/stats` with `{"total":...}`, and `/api/download` redirects to the latest release's `.dmg` on GitHub.
