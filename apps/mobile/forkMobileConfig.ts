import type { ExpoConfig } from "expo/config";

import { LATHE_EMBER } from "@lathe/shared/forkBrandMark";
import { FORK_IDENTITY } from "@lathe/shared/forkIdentity";

/**
 * Fork-only. Lathe's mobile identity applied to upstream's Expo config, so app.config.ts
 * takes it through one import and two one-line swaps (`forkMobileVariants`, `forkMobileConfig`).
 */

type VariantName = keyof typeof FORK_IDENTITY.mobile.variants;

interface AndroidBrand {
  readonly androidAdaptiveForeground: string;
  readonly androidAdaptiveBackgroundColor: string;
  readonly androidNotificationColor: string;
}

interface VariantIdentity {
  readonly appName: string;
  readonly scheme: string;
  readonly iosBundleIdentifier: string;
  readonly androidPackage: string;
  readonly assets: AndroidBrand;
}

type ForkVariant<V extends VariantIdentity> = Omit<V, keyof VariantIdentity> &
  Omit<VariantIdentity, "assets"> & {
    readonly assets: Omit<V["assets"], keyof AndroidBrand> & AndroidBrand;
  };

// Background fills from each assets/lathe icon.json; dev's light ground needs its dark caret.
// scripts/fork-export-android-icons.ts draws the images.
const ANDROID_BRAND: Readonly<Record<VariantName, AndroidBrand>> = {
  production: {
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
    androidAdaptiveBackgroundColor: "#231c2b",
    androidNotificationColor: LATHE_EMBER,
  },
  preview: {
    androidAdaptiveForeground: "./assets/android-icon-foreground.png",
    androidAdaptiveBackgroundColor: "#16111c",
    androidNotificationColor: LATHE_EMBER,
  },
  development: {
    androidAdaptiveForeground: "./assets/android-icon-foreground-dev.png",
    androidAdaptiveBackgroundColor: "#f4f4f6",
    androidNotificationColor: LATHE_EMBER,
  },
};

export const forkMobileVariants = <T extends Readonly<Record<VariantName, VariantIdentity>>>(
  variants: T,
): { readonly [K in VariantName]: ForkVariant<T[K]> } =>
  Object.fromEntries(
    Object.entries(variants).map(([name, variant]) => {
      const fork = FORK_IDENTITY.mobile.variants[name as VariantName];
      return [
        name,
        {
          ...variant,
          appName: fork.appName,
          scheme: fork.scheme,
          iosBundleIdentifier: fork.appId,
          androidPackage: fork.appId,
          assets: { ...variant.assets, ...ANDROID_BRAND[name as VariantName] },
        },
      ];
    }),
  ) as { readonly [K in VariantName]: ForkVariant<T[K]> };

export const forkMobileConfig = (config: ExpoConfig): ExpoConfig => {
  const { expoOwner, expoSlug, easProjectId, appleTeamId } = FORK_IDENTITY.mobile;
  // Associated domains and verified Android links need files on upstream's hosts (Clerk,
  // app.t3.codes) that list upstream's app IDs, so they can never verify for Lathe.
  const { associatedDomains: _associatedDomains, ...ios } = config.ios ?? {};
  const android = config.android ?? {};
  return {
    ...config,
    owner: expoOwner,
    slug: expoSlug,
    ...(config.updates
      ? { updates: { ...config.updates, url: `https://u.expo.dev/${easProjectId}` } }
      : {}),
    ios: { ...ios, appleTeamId },
    android: {
      ...android,
      intentFilters: android.intentFilters?.filter((filter) => !filter.autoVerify),
    },
    // Native Apple sign-in goes through upstream's Clerk instance, which doesn't know Lathe's app.
    plugins: config.plugins?.map((plugin) =>
      Array.isArray(plugin) && plugin[0] === "@clerk/expo"
        ? [plugin[0], { ...plugin[1], appleSignIn: false }]
        : plugin,
    ),
    extra: {
      ...config.extra,
      eas: { ...config.extra?.eas, projectId: easProjectId },
    },
  };
};
