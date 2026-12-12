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

it.each([
  [undefined, "codes.lathe.app", "lathe", "Lathe"],
  ["production", "codes.lathe.app", "lathe", "Lathe"],
  ["preview", "codes.lathe.app.preview", "lathe-preview", "Lathe Preview"],
  ["development", "codes.lathe.app.dev", "lathe-dev", "Lathe Dev"],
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
  // Hosted thread links open the app once Lathe's hosted app lists it.
  const host = FORK_IDENTITY.mobile.hostedAppHost;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
});

it("names no Expo project or Apple team but Lathe's own", async () => {
  const config = await loadConfig("production");
  expect(config.owner).toBe(FORK_IDENTITY.mobile.expoOwner ?? undefined);
  expect(config.extra?.eas?.projectId).toBe(FORK_IDENTITY.mobile.easProjectId ?? undefined);
  expect(config.ios?.appleTeamId).toBe(FORK_IDENTITY.mobile.appleTeamId ?? undefined);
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

it("takes Clerk's associated domains from the publishable key", async () => {
  const withKey = await loadConfig("production", clerkPublishableKey("clerk.lathe.example"));
  expect(withKey.ios?.associatedDomains).toEqual(
    expect.arrayContaining(["applinks:clerk.lathe.example", "webcredentials:clerk.lathe.example"]),
  );
  const withoutKey = await loadConfig("production");
  expect(withoutKey.ios?.associatedDomains).toEqual([
    `applinks:${FORK_IDENTITY.mobile.hostedAppHost}`,
  ]);
});
