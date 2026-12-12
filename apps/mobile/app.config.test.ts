import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

const clerkPublishableKey = (hostname: string): string => `pk_test_${btoa(`${hostname}$`)}`;

async function loadConfig(variant: string | undefined, clerkKey?: string) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", clerkKey);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

// The identity the Lathe Code app ships with in App Store Connect and Expo.
it.each([
  [undefined, "us.ainslies.lathe", "lathe-mobile", "Lathe"],
  ["production", "us.ainslies.lathe", "lathe-mobile", "Lathe"],
  ["preview", "us.ainslies.lathe.preview", "lathe-mobile-preview", "Lathe Preview"],
  ["development", "us.ainslies.lathe.dev", "lathe-mobile-dev", "Lathe Dev"],
])("gives APP_VARIANT=%j Lathe's own identifiers", async (value, identifier, scheme, name) => {
  const config = await loadConfig(value);
  expect(config.name).toBe(name);
  expect(config.slug).toBe("lathe");
  expect(config.scheme).toBe(scheme);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    `$(AppIdentifierPrefix)${identifier}`,
  ]);
  const json = JSON.stringify(config);
  expect(json).toContain(`group.${identifier}`);
  expect(json).toContain(`${identifier}.widgets`);
  expect(json).toContain(`${identifier}.sharing`);
  // Spelled in parts so the fork rename codemod leaves the upstream name in this assertion.
  expect(json).not.toContain(["T", "3 Code"].join(""));
  // Hosted thread links open the app once Lathe's hosted app lists it.
  const host = FORK_IDENTITY.mobile.hostedAppHost;
  expect(config.ios?.associatedDomains).toEqual([`applinks:${host}`]);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
});

it("builds and updates under Lathe's Expo project and Apple team", async () => {
  const config = await loadConfig("production");
  expect(config.owner).toBe("jamesainslies-team");
  expect(config.ios?.appleTeamId).toBe("3U3UBDKJSF");
  expect(config.extra?.eas?.projectId).toBe("3d3c85b9-b856-41a8-8622-40774bca144a");
  expect(config.updates?.url).toBe("https://u.expo.dev/3d3c85b9-b856-41a8-8622-40774bca144a");
  const json = JSON.stringify(config);
  for (const upstream of [
    "pingdotgg",
    "d763fcb8",
    "ARK85ZXQ4Z",
    "clerk.t3.codes",
    "app.t3.codes",
  ]) {
    expect(json).not.toContain(upstream);
  }
});

it("entitles Clerk's passkey domain and Sign in with Apple", async () => {
  const config = await loadConfig("production", clerkPublishableKey("clerk.lathe.example"));
  expect(config.ios?.associatedDomains).toEqual([
    `applinks:${FORK_IDENTITY.mobile.hostedAppHost}`,
    "webcredentials:clerk.lathe.example",
  ]);
  const clerk = config.plugins?.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === "@clerk/expo",
  );
  expect(clerk).toEqual(["@clerk/expo", expect.objectContaining({ appleSignIn: true })]);
});

it.each([
  ["production", "#231c2b", "./assets/android-icon-foreground.png"],
  ["preview", "#16111c", "./assets/android-icon-foreground.png"],
  ["development", "#f4f4f6", "./assets/android-icon-foreground-dev.png"],
])("gives the %s Android icon Lathe's background and caret", async (variant, color, foreground) => {
  const config = await loadConfig(variant);
  expect(config.android?.adaptiveIcon?.backgroundColor).toBe(color);
  expect(config.android?.adaptiveIcon?.foregroundImage).toBe(foreground);
  const notifications = config.plugins?.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === "expo-notifications",
  );
  expect(notifications).toEqual([
    "expo-notifications",
    expect.objectContaining({ color: "#FF5A1F" }),
  ]);
});
