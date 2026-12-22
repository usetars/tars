import type { NextConfig } from "next";
import { unstable_readConfig } from "wrangler";

// The site's address is the Worker's SITE_URL variable, written once in
// wrangler.jsonc. The pages, robots.txt, the sitemap and the preview picture's
// URL are rendered by `next build`, before the Worker exists, so the build reads
// the same variable from the same file (src/lib/site.ts).
const { vars } = unstable_readConfig({ config: "wrangler.jsonc" }, { hideWarnings: true });
const siteUrl = vars.SITE_URL;
if (typeof siteUrl !== "string" || !/^https?:\/\/[^/]+$/.test(siteUrl)) {
  throw new Error(`wrangler.jsonc: vars.SITE_URL must be the site's origin, such as https://tars.cloud, not ${JSON.stringify(siteUrl)}`);
}

const nextConfig: NextConfig = {
  // next dev writes no AGENTS.md: under an agent it would leave an untracked file in
  // every worktree, and scripts/worktree.mjs never removes a worktree with one
  agentRules: false,
  env: { SITE_URL: siteUrl },
  // The Worker has no image service: the two pictures are served as they are,
  // from the static files, cached for good (public/_headers).
  images: { unoptimized: true },
};

export default nextConfig;
