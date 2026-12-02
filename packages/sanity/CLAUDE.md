# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Monorepo Context

`@fils/sanity` lives at `packages/sanity` inside the `fils` Yarn workspaces monorepo (`packages/*`). The root offers two scripts:

```bash
yarn clean        # removes all lib/ build outputs across packages
yarn build-all    # installs/builds a curated subset of packages in dependency order
```

Individual packages are built with:

```bash
yarn build        # runs tsc — compiles src/ → lib/
yarn prepublishOnly  # runs build before npm publish
```

There are no tests and no lint scripts in this package.

## Package: @fils/sanity

A Node.js utility library for consuming Sanity CMS in front-end / static-site build pipelines. Requires a `.env` file with:

- `SANITY_PROJECT_ID`
- `SANITY_DATASET`
- `SANITY_API_VERSION`
- `SANITY_TOKEN`

**Build:** TypeScript → `lib/` via `tsc` (NodeNext module resolution, ES2022 target, declarations emitted).

### Module map (`src/main.ts` re-exports everything)

| Module | Purpose |
|--------|---------|
| `src/api/client.ts` | Creates the singleton `sanityClient` and `sanityConfig` using `@sanity/client` + dotenv |
| `src/api/api.ts` | GROQ query helpers: `getPage`, `getPosts`, `getCustomQuery`, `deletePost`, `slugify` |
| `src/api/image.ts` | URL construction from `SanityImageAssetDocument`: `imageUrl`, `imageRatio`, `getImageWidth/Height` — builds CDN URLs from the asset `_ref` string |
| `src/api/files.ts` | Static-site asset download pipeline: `downloadFile` (fire-and-forget), `downloadFileSync`, `downloadAsset`, `getImageFile`, `getImageSrcSet`, `updateDistributionSettings` |
| `src/utils.ts` | `getLanguageValueMap` — flattens Sanity's internationalised array into a `{ key: value }` map |

### Asset download pattern (files.ts)

`downloadFile` fires in parallel (fire-and-forget) and deduplicates via a `downloadPromises` Map. Call `initDownloadSession()` at the start of each data-load pass, then call `updateDistributionSettings(basePath, staticPath)` before any downloads if the defaults (`public` / `/cms-assets`) differ from your setup. `getSessionProgress()` returns 0–1.

### Responsive images: `getImageSrcSet` (2026-07-30)

`getImageFile(img, options)` has always downloaded exactly one width variant per call. `getImageSrcSet(img, options, suffix?)` wraps it to download a whole width ladder in parallel and return `{src, srcset, sizes}` ready to spread onto an `<img>`/`<source>`:

```ts
const hero = await getImageSrcSet(doc.heroImage, { preset: 'hero', sizes: '100vw', quality: 85 });
// { src: '/cms-assets/....-2560&w=2560.webp',
//   srcset: '/cms-assets/...-960&w=960.webp 960w, ... 2560w',
//   sizes: '100vw' }
```

- **Widths** come from `options.widths` (explicit array, e.g. `[480, 800, 1200]` for a one-off case) or `options.preset` (`'default'` or `'hero'`, see `imageSrcSetPresets`), defaulting to `'default'`. Each width goes through the normal `getImageFile`/`downloadFile` path, so per-width caching, dedup and session-progress tracking all apply exactly as if `getImageFile` had been called once per width — nothing new to know there.
- **Why only two short presets, not a long device-width enumeration:** these are build-time downloads written to the static output on every build, not requests against an on-demand image CDN — every extra width is a real file. `default: [640, 960, 1280, 1920]` suits inline/card images; `hero: [960, 1440, 1920, 2560]` suits full-bleed/background images that can occupy the entire viewport on large screens. Add a new named preset (or just pass `widths` directly) rather than growing either ladder for a specific use case.
- **`sizes`** (the HTML `sizes` attribute — how much of the viewport width the image actually occupies at each breakpoint) is a layout/CSS concern this function has no visibility into, so it's always caller-supplied via `options.sizes`, defaulting to `'100vw'` only when omitted. Get this wrong (e.g. leaving the `100vw` default on a half-width grid image) and the browser downloads a larger variant than it needs — it doesn't break anything visually, so it's an easy thing to forget to override.
- **`src` (the no-JS/no-srcset-support fallback)** is always the *largest* generated width's URL, not the smallest or a middle one — `widths` is sorted ascending internally before picking `urls[urls.length - 1]`, so this holds even for a hand-passed, unsorted `widths` array. Optimizes for "never looks soft" over "never over-downloads" for that fallback path specifically.
- Front-end consumption (a Nunjucks macro rendering the `{src, srcset, sizes}` object as real `<img>` attributes) lives one layer up, in `@fil-studio/create-project`'s Sanity add-on template — see that repo's `CLAUDE.md`. This package only produces the data; it has no opinion on markup.

## Package: @fils/sanity-components

A companion Sanity Studio React component library at `packages/sanity-components`. Same build setup (tsc, `lib/`).

Two entry points:
- `@fils/sanity-components` — SEO schemas, video schemas, env display, validators
- `@fils/sanity-components/deploy` — `DeployButton`, `GithubTokenConfig` (requires optional `@sanity/studio-secrets`)

Components with optional peer dependencies (`@sanity/studio-secrets`, `@sanity/dashboard`, `sanity-plugin-dashboard-widget-netlify`) must be imported via the `/deploy` subpath to avoid errors when those deps are absent.
