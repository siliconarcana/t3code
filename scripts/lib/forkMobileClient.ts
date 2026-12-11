/**
 * Fork-only. The installed mobile builds upstream's device tooling launches, from FORK_IDENTITY, so
 * Metro, e2e and scenarios open Lathe's bundle ids and schemes instead of com.t3tools.t3code.
 */
import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";

type MobileVariant =
  (typeof FORK_IDENTITY.mobile.variants)[keyof typeof FORK_IDENTITY.mobile.variants];

const client = ({ appId, scheme, appName }: MobileVariant) => ({
  appId,
  scheme,
  // Expo prebuild names the Xcode workspace, scheme and .app after the app name's letters and digits.
  xcodeName: appName.replace(/[^A-Za-z0-9]/g, ""),
});

export const FORK_MOBILE_DEV_CLIENT = client(FORK_IDENTITY.mobile.variants.development);
export const FORK_MOBILE_PRODUCTION_CLIENT = client(FORK_IDENTITY.mobile.variants.production);
