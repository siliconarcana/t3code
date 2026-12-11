/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch, effecttsgo/global-console -- standalone operator migration CLI executed directly under Node. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CliArgs {
  readonly url: string;
  readonly configPath: string;
  readonly statePath?: string;
  readonly token?: string;
  readonly dryRun: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let url = "https://iris-staging.ainslies.us";
  let configPath = "";
  let statePath: string | undefined;
  let token = process.env.IRIS_TOKEN;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--url" && next) {
      url = next;
      i += 1;
    } else if (arg === "--config" && next) {
      configPath = next;
      i += 1;
    } else if (arg === "--state" && next) {
      statePath = next;
      i += 1;
    } else if (arg === "--token" && next) {
      token = next;
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  if (!configPath) {
    throw new Error(
      "Usage: node scripts/migrate-from-go.ts --config <config.json> [--state <state.json>] [--url <iris-url>] [--token <jwt>] [--dry-run]",
    );
  }

  return {
    url: url.replace(/\/+$/u, ""),
    configPath: NodePath.resolve(configPath),
    ...(statePath ? { statePath: NodePath.resolve(statePath) } : {}),
    ...(token ? { token } : {}),
    dryRun,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const configJson = NodeFS.readFileSync(args.configPath, "utf8");
  const stateJson = args.statePath ? NodeFS.readFileSync(args.statePath, "utf8") : undefined;

  const parsedConfig = JSON.parse(configJson) as {
    readonly accounts?: ReadonlyArray<unknown>;
    readonly modelRoutes?: ReadonlyArray<unknown>;
    readonly fallbackRoutes?: ReadonlyArray<unknown>;
    readonly codexRoutes?: ReadonlyArray<unknown>;
  };

  console.log(
    JSON.stringify(
      {
        mode: args.dryRun ? "dry-run" : "live-import",
        target: `${args.url}/v2/rpc/ops.importLegacyState`,
        accounts: parsedConfig.accounts?.length ?? 0,
        modelRoutes: parsedConfig.modelRoutes?.length ?? 0,
        fallbackRoutes: parsedConfig.fallbackRoutes?.length ?? 0,
        codexRoutes: parsedConfig.codexRoutes?.length ?? 0,
        hasStateJson: stateJson !== undefined,
      },
      null,
      2,
    ),
  );

  if (args.dryRun) return;
  if (!args.token) {
    throw new Error("IRIS_TOKEN environment variable or --token <jwt> is required for live import");
  }

  const response = await fetch(`${args.url}/v2/rpc/ops.importLegacyState`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${args.token}`,
    },
    body: JSON.stringify({
      configJson,
      ...(stateJson !== undefined ? { stateJson } : {}),
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Migration failed (${response.status}): ${text}`);
  }

  console.log("Import report:", text);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
