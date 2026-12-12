import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";

const LATHE_MOBILE_BUNDLE_IDS = [
  "us.ainslies.lathe",
  "us.ainslies.lathe.preview",
  "us.ainslies.lathe.dev",
];

export const latheAppleAppSiteAssociation = () => ({
  applinks: {
    details: [
      {
        appIDs: LATHE_MOBILE_BUNDLE_IDS.map((id) => `${FORK_IDENTITY.mobile.appleTeamId}.${id}`),
        components: [{ "/": "/threads/*" }],
      },
    ],
  },
});

/**
 * Files written over the web build before upload. apps/web/public carries upstream's app ids;
 * Android app links stay empty until an EAS Android build gives Lathe a signing certificate.
 */
export const latheWellKnownFiles = () => {
  const association = `${JSON.stringify(latheAppleAppSiteAssociation(), null, 2)}\n`;
  return {
    ".well-known/apple-app-site-association": association,
    ".well-known/apple-app-site-association.json": association,
    ".well-known/assetlinks.json": "[]\n",
    _headers: "/.well-known/apple-app-site-association\n  Content-Type: application/json\n",
  };
};
