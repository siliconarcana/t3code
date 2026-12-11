import type { ProviderInstanceEnvironment } from "@lathe/contracts";
import { stripAppImageRuntimeEnv } from "@lathe/shared/appImageRuntimeEnv";
import * as HostProcess from "@lathe/shared/HostProcess";
import { vendorCliInstallDirectories } from "@lathe/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * A view of `base` with `overrides` on top; an `undefined` override hides the inherited name.
 * Desktop shell discovery patches process.env after drivers start, so the view must not copy it.
 */
export function overlayEnvironment(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const local = { ...overrides };
  const read = (key: string) => (Object.hasOwn(local, key) ? local[key] : base[key]);
  return new Proxy<NodeJS.ProcessEnv>(
    {},
    {
      get: (_, key) => (typeof key === "string" ? read(key) : undefined),
      has: (_, key) => typeof key === "string" && read(key) !== undefined,
      set: (_, key, value) => {
        if (typeof key === "string") local[key] = value === undefined ? undefined : String(value);
        return true;
      },
      deleteProperty: (_, key) => {
        if (typeof key === "string") local[key] = undefined;
        return true;
      },
      ownKeys: () =>
        [...new Set([...Object.keys(base), ...Object.keys(local)])].filter(
          (key) => read(key) !== undefined,
        ),
      getOwnPropertyDescriptor: (_, key) => {
        const value = typeof key === "string" ? read(key) : undefined;
        return value === undefined
          ? undefined
          : { value, writable: true, enumerable: true, configurable: true };
      },
    },
  );
}

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI Lathe just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return windows ? trimmed.toLowerCase() : trimmed;
  };
  const vendorDirectories = vendorCliInstallDirectories({
    platform,
    home: yield* HostProcess.HomeDirectory,
    env: installEnv,
  });
  const withVendorDirectories = (path: string) => {
    const present = new Set(path.split(delimiter).map(normalize));
    const missing = vendorDirectories.filter((directory) => !present.has(normalize(directory)));
    return missing.length === 0 ? path : [path, ...missing].join(delimiter);
  };
  if (withVendorDirectories(current) === current) return env;
  // Fork: a view, not a copy, so a PATH the desktop patches into the environment after startup
  // still reaches the processes started from it.
  const livePath = (target: NodeJS.ProcessEnv) => {
    const path = target[key];
    return path === undefined ? undefined : withVendorDirectories(path);
  };
  return new Proxy(env, {
    get: (target, name) => (name === key ? livePath(target) : Reflect.get(target, name)),
    getOwnPropertyDescriptor: (target, name) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, name);
      return name === key && descriptor ? { ...descriptor, value: livePath(target) } : descriptor;
    },
  });
});

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const overrides: Record<string, string | undefined> = {};
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(hostEnv)) {
        if (inherited.toUpperCase() === name) overrides[inherited] = undefined;
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    overrides[name] =
      typeof variable.value === "string"
        ? expandHomeVariable(name, variable.value, home)
        : undefined;
  }
  // Outside an AppImage hostEnv is baseEnv itself, so later shell discovery still reads through.
  return overlayEnvironment(hostEnv, overrides);
});
