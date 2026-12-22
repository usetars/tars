import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Every page of the site is rendered once, by `next build`, and served from the
// Worker's static files: a read-only cache, so no R2, KV, D1 or Durable Object.
// The two API routes run on each request (README.md, "Deploy").
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
