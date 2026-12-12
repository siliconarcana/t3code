import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

const ZONE = "lathe.codes";
const APP_HOST = `app.${ZONE}`;
const COMPATIBILITY = { date: "2026-05-22" };

// Lathe Connect's public client settings, baked into the hosted bundle like upstream's Vercel build.
const HOSTED_APP_BUILD_ENV = {
  VITE_LATHE_RELAY_URL: `https://relay.${ZONE}`,
  VITE_CLERK_PUBLISHABLE_KEY: "pk_live_Y2xlcmsubGF0aGUuY29kZXMk",
  VITE_CLERK_JWT_TEMPLATE: "lathe-connect",
  VITE_CLERK_CLI_OAUTH_CLIENT_ID: "F2njqFotINnjoz5q",
  VITE_HOSTED_APP_URL: `https://${APP_HOST}`,
  VITE_HOSTED_APP_CHANNEL: "latest",
};

// Production only: lathe.codes (home, privacy, terms) and the hosted web app on app.lathe.codes.
export default Alchemy.Stack(
  "LatheWeb",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const site = yield* Cloudflare.Website.StaticSite("LatheSite", {
      command: "npm run --silent web:build-site",
      cwd: import.meta.dirname,
      outdir: "dist/site",
      compatibility: COMPATIBILITY,
      domain: ZONE,
      assets: { htmlHandling: "auto-trailing-slash" },
    });
    const app = yield* Cloudflare.Website.StaticSite("LatheApp", {
      command: "npm run --silent web:build-app",
      cwd: import.meta.dirname,
      outdir: "../../apps/web/dist",
      env: HOSTED_APP_BUILD_ENV,
      compatibility: COMPATIBILITY,
      domain: APP_HOST,
      assets: { notFoundHandling: "single-page-application" },
    });
    return { site: site.url, app: app.url };
  }),
);
