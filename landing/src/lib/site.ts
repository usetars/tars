/**
 * The site's own address, for the few places that need it whole: robots.txt,
 * the sitemap and the preview picture's URL. It is the Worker's SITE_URL
 * variable in wrangler.jsonc, which next.config.ts hands to the build; outside
 * a build (a test importing this file), the local dev server.
 */
export const SITE_URL = process.env.SITE_URL ?? 'http://localhost:3000';
