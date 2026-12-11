import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

const { mobile } = FORK_IDENTITY;

it.each([
  [undefined, mobile.variants.production],
  ["development", mobile.variants.development],
  ["preview", mobile.variants.preview],
  ["production", mobile.variants.production],
])("uses Lathe's app identity for APP_VARIANT=%j", async (value, identity) => {
  const config = await loadConfig(value);
  expect(config.name).toBe(identity.appName);
  expect(config.scheme).toBe(identity.scheme);
  expect(config.ios?.bundleIdentifier).toBe(identity.appId);
  expect(config.android?.package).toBe(identity.appId);
  expect(config.ios?.entitlements?.["keychain-access-groups"]).toEqual([
    `$(AppIdentifierPrefix)${identity.appId}`,
  ]);
  const json = JSON.stringify(config);
  expect(json).toContain(`group.${identity.appId}`);
  expect(json).toContain(`${identity.appId}.widgets`);
  expect(json).toContain(`${identity.appId}.sharing`);
  expect(json).not.toContain("com.t3tools");
});

it("builds and updates under Lathe's Expo project and Apple team", async () => {
  const config = await loadConfig("production");
  expect(config.owner).toBe(mobile.expoOwner);
  expect(config.slug).toBe(mobile.expoSlug);
  expect(config.ios?.appleTeamId).toBe(mobile.appleTeamId);
  expect(mobile.easProjectId).toMatch(/^[0-9a-f-]{36}$/);
  expect(config.extra?.eas?.projectId).toBe(mobile.easProjectId);
  expect(config.updates?.url).toBe(`https://u.expo.dev/${mobile.easProjectId}`);
});

it("drops app links that only upstream's hosted app can verify", async () => {
  const config = await loadConfig("production");
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.android?.intentFilters?.some((filter) => filter.autoVerify)).toBeFalsy();
});

it("names Lathe in every user-facing string", async () => {
  const config = await loadConfig("production");
  // Spelled in parts so the fork rename codemod leaves the upstream name in this assertion.
  expect(JSON.stringify(config)).not.toContain(["T", "3 Code"].join(""));
  expect(config.ios?.infoPlist?.NSLocalNetworkUsageDescription).toContain("Lathe");
});

it("leaves out Sign in with Apple, which needs upstream's Clerk instance", async () => {
  const config = await loadConfig("production");
  const clerk = config.plugins?.find(
    (plugin) => Array.isArray(plugin) && plugin[0] === "@clerk/expo",
  );
  expect(clerk).toEqual(["@clerk/expo", expect.objectContaining({ appleSignIn: false })]);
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
