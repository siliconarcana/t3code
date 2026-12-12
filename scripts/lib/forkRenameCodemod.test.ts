import { describe, expect, it } from "vite-plus/test";

import {
  parseTrackedFiles,
  renameForkPath,
  renameForkSymlinkTarget,
  renameForkText,
} from "./forkRenameCodemod.ts";

const rename = (path: string, text: string) => renameForkText(path, text).text;

describe("renameForkText", () => {
  it.each<readonly [string, string, string]>([
    [
      "apps/web/src/a.ts",
      'import { X } from "@t3tools/contracts";',
      'import { X } from "@lathe/contracts";',
    ],
    [
      "apps/marketing/src/pages/schema/t3.json.ts",
      'import { schema } from "@t3tools/shared/t3ProjectFile";',
      'import { schema } from "@lathe/shared/latheProjectFile";',
    ],
    [
      "apps/web/src/a.tsx",
      "export function T3ComposerEditorView() {}",
      "export function LatheComposerEditorView() {}",
    ],
    [
      "apps/web/src/a.ts",
      "const t3Home = resolveT3Home();",
      "const latheHome = resolveLatheHome();",
    ],
    [
      "apps/server/src/workspace/TaskFolders.ts",
      "              T3_WORKTREE_BRANCH: branch,",
      "              LATHE_WORKTREE_BRANCH: branch,",
    ],
    [
      "docs/user/multi-repo-projects.md",
      "| `T3_PROJECT_ROOT`          | The project folder.                                        |",
      "| `LATHE_PROJECT_ROOT`          | The project folder.                                        |",
    ],
    [
      "apps/web/src/a.ts",
      'const message = "Restart T3 Code?";',
      'const message = "Restart Lathe?";',
    ],
    [
      "apps/web/src/components/mcp/mcpApps.ts",
      "`https://poke.com/integrations/new?name=T3%20Code&url=${url}`",
      "`https://poke.com/integrations/new?name=Lathe&url=${url}`",
    ],
    [
      "apps/server/src/cli/config.ts",
      'Config.String("T3CODE_HOME")',
      'Config.String("LATHE_HOME")',
    ],
    ["apps/server/src/x.ts", "const url = env.T3_MCP_URL;", "const url = env.LATHE_MCP_URL;"],
    [
      "packages/client-runtime/src/authorization/remote.test.ts",
      '"&client_label=T3+Code+Mobile&client_device_type=mobile"',
      '"&client_label=Lathe+Mobile&client_device_type=mobile"',
    ],
    [
      "apps/mobile/src/a.test.ts",
      'expect(filterProjectScopes(scopes, "  T3 CODE ")).toEqual([code]);',
      'expect(filterProjectScopes(scopes, "  LATHE ")).toEqual([code]);',
    ],
    ["apps/server/src/x.ts", '"mcp__t3-code__t3_thread_list",', '"mcp__lathe__lathe_thread_list",'],
    ["apps/server/src/x.ts", "  t3_mcp_server_update: x,", "  lathe_mcp_server_update: x,"],
    [
      "packages/shared/src/t3McpToolPresentation.ts",
      'const T3_MCP_SERVER_ALIASES = new Set([\n  "t3-code",\n  "t3_code",\n  "t3code",\n]);',
      'const LATHE_MCP_SERVER_ALIASES = new Set([\n  "lathe",\n  "t3-code",\n  "t3_code",\n  "t3code",\n]);',
    ],
    [
      "packages/shared/src/assistantCitations.ts",
      'const CITATION_PROTOCOL = "t3-citation:";',
      'const CITATION_PROTOCOL = "lathe-citation:";',
    ],
    ["docs/user/install.md", "Run `t3 serve` to start.", "Run `lathe serve` to start."],
    ["docs/user/install.md", "Or run `npx t3` once.", "Or run `npx @jamesainslie/lathe` once."],
    [
      "apps/server/src/cli/update.ts",
      "`Updated to t3@${version}.`",
      "`Updated to @jamesainslie/lathe@${version}.`",
    ],
    [
      "apps/web/src/i18n/translations/sv.json",
      '"x": "Skapar T3-trådar och T3:s systemavtryck",',
      '"x": "Skapar Lathe-trådar och Lathe:s systemavtryck",',
    ],
    [
      "apps/web/src/i18n/translations/de.json",
      '"x": "Dein T3-Connect-Konto und T3-Chat-Abo",',
      '"x": "Dein Lathe-Connect-Konto und T3-Chat-Abo",',
    ],
    [
      "apps/server/src/cli/up.ts",
      '"Allow access through T3 Connect with your T3 account.",',
      '"Allow access through Lathe Connect with your Lathe account.",',
    ],
    [
      "apps/web/src/components/settings/SettingsPanels.tsx",
      "T3 Connect and the other T3 services it uses follow T3 Tools' privacy policy.",
      "Lathe Connect and the other T3 services it uses follow T3 Tools' privacy policy.",
    ],
    [
      "infra/relay/src/agentActivity/agentActivityAggregate.ts",
      '      title: "T3 Code",',
      '      title: "Lathe",',
    ],
    [
      "infra/relay/src/monitoring.ts",
      '    name: "T3 Connect relay: links failing",',
      '    name: "Lathe Connect relay: links failing",',
    ],
    [
      "infra/relay/src/accounts/AccountEmails.ts",
      "Uninstalling T3 Code doesn't remove it. Delete the .t3 folder in your home folder.",
      "Uninstalling Lathe doesn't remove it. Delete the .lathe folder in your home folder.",
    ],
    [
      "docs/internals/iris-v2-architecture.md",
      "[06_t3-connect.md](file:///fast/code/t3code-fork/docs/internals/06_t3-connect.md)",
      "[06_lathe-connect.md](file:///fast/code/t3code-fork/docs/internals/06_lathe-connect.md)",
    ],
    // Lathe Connect's protocol and resources: writers and readers rename together.
    [
      "apps/server/src/x.ts",
      'headers["x-t3-relay-delivery-id"]',
      'headers["x-lathe-relay-delivery-id"]',
    ],
    [
      "infra/relay/src/auth/RelayTokens.ts",
      'const ACCESS_TOKEN_TYP = "t3-relay-dpop-access+jwt";',
      'const ACCESS_TOKEN_TYP = "lathe-relay-dpop-access+jwt";',
    ],
    [
      "packages/shared/src/relayJwt.ts",
      'export const RELAY_LINK_PROOF_TYP = "t3-env-link+jwt";',
      'export const RELAY_LINK_PROOF_TYP = "lathe-env-link+jwt";',
    ],
    [
      "apps/server/src/cloud/CloudLink.ts",
      "  iss: `t3-env:${environmentId}`,",
      "  iss: `lathe-env:${environmentId}`,",
    ],
    [
      "packages/contracts/src/environmentHttp.ts",
      'HttpApiEndpoint.post("t3MintCredential", "/api/t3-connect/mint-credential", {',
      'HttpApiEndpoint.post("latheMintCredential", "/api/lathe-connect/mint-credential", {',
    ],
    [
      "packages/contracts/src/relay.ts",
      'export const RelayPublicClientId = Schema.Literals(["t3-mobile", "t3-web"]);',
      'export const RelayPublicClientId = Schema.Literals(["lathe-mobile", "lathe-web"]);',
    ],
    ["packages/contracts/src/relay.ts", '  "t3_relay",', '  "lathe_relay",'],
    [
      "packages/shared/src/hostRequest.ts",
      "hash(`t3-host-request-address-v1:${address}`)",
      "hash(`lathe-host-request-address-v1:${address}`)",
    ],
    ["infra/relay/src/db.ts", '  name: "t3coderelay",', '  name: "latheconnect",'],
    [
      "infra/relay/src/deploymentConfig.ts",
      'const MANAGED_ENDPOINT_TUNNEL_PREFIX = "t3coderelay-managedendpoint";',
      'const MANAGED_ENDPOINT_TUNNEL_PREFIX = "latheconnect-managedendpoint";',
    ],
    [
      "infra/relay/src/environments/ManagedTunnelBinding.ts",
      'Binding.Service<ManagedTunnel>("T3CodeRelay.ManagedTunnel");',
      'Binding.Service<ManagedTunnel>("LatheConnect.ManagedTunnel");',
    ],
    [
      "infra/relay/src/hooks/HookInbox.ts",
      '>()("t3code-relay/hooks/HookInbox") {}',
      '>()("lathe-connect/hooks/HookInbox") {}',
    ],
    [
      "infra/relay/src/t3chat/T3ChatAccounts.ts",
      '>()("t3code-relay/t3chat/T3ChatAccounts") {}',
      '>()("lathe-connect/t3chat/T3ChatAccounts") {}',
    ],
    [
      "infra/relay/src/auth/RelayTokens.test.ts",
      '  clerkJwtAudience: "t3-code-relay",',
      '  clerkJwtAudience: "lathe-connect",',
    ],
    [
      "apps/mobile-nitro/src/cloud/config.ts",
      'export const CLERK_RELAY_JWT_TEMPLATE = "t3-relay";',
      'export const CLERK_RELAY_JWT_TEMPLATE = "lathe-connect";',
    ],
    [
      "infra/relay/src/observability.ts",
      '  name: relayResourceNameForStage("t3-code-relay-traces", stage),',
      '  name: relayResourceNameForStage("lathe-connect-traces", stage),',
    ],
    [
      "infra/relay/src/observability.ts",
      '  name: relayResourceNameForStage("t3-code-mobile-logs", stage),',
      '  name: relayResourceNameForStage("lathe-mobile-logs", stage),',
    ],
    [
      "infra/relay/src/clientConfig.ts",
      "  T3CODE_RELAY_URL: config.url,",
      "  LATHE_RELAY_URL: config.url,",
    ],
    [
      "infra/relay/src/agentActivity/FcmDeliveries.ts",
      '  t3_kind: "agent_activity",',
      '  lathe_kind: "agent_activity",',
    ],
    [
      "infra/relay/src/accounts/AccountEmails.ts",
      'export const ACCOUNT_EMAIL_REPLY_TO = "privacy@t3.tools";',
      'export const ACCOUNT_EMAIL_REPLY_TO = "privacy@lathe.codes";',
    ],
    [
      "infra/relay/src/monitoring.ts",
      '  url startswith "https://relay.t3.codes/v1/environments/" and',
      '  url startswith "https://relay.lathe.codes/v1/environments/" and',
    ],
    [
      "infra/relay/src/monitoring.ts",
      "| extend surface = tostring(['resource.custom']['t3.client.surface'])",
      "| extend surface = tostring(['resource.custom']['lathe.client.surface'])",
    ],
    [
      ".github/workflows/relay-preview.yml",
      "  - --filter=t3code-relay...",
      "  - --filter=lathe-connect...",
    ],
    // The mobile app's own identity: the shipped us.ainslies.lathe and the lathe-mobile schemes.
    [
      "apps/mobile/app.config.ts",
      '    iosBundleIdentifier: "com.t3tools.t3code.dev",',
      '    iosBundleIdentifier: "us.ainslies.lathe.dev",',
    ],
    [
      "apps/mobile/app.config.ts",
      "    groupIdentifier: `group.com.t3tools.t3code`,",
      "    groupIdentifier: `group.us.ainslies.lathe`,",
    ],
    [
      "apps/mobile/app.config.ts",
      '    scheme: "t3code-preview",',
      '    scheme: "lathe-mobile-preview",',
    ],
    ["apps/mobile/app.config.ts", '    scheme: "t3code",', '    scheme: "lathe-mobile",'],
    ["apps/mobile/app.config.ts", '  slug: "t3-code",', '  slug: "lathe",'],
    ["apps/mobile/app.config.ts", '    appName: "T3 Code Dev",', '    appName: "Lathe Dev",'],
    [
      "apps/mobile/modules/t3-terminal/android/build.gradle",
      "group = 'com.t3tools.terminal'",
      "group = 'us.ainslies.terminal'",
    ],
    [
      "apps/mobile/modules/t3-terminal/expo-module.config.json",
      '"modules": ["expo.modules.t3terminal.T3TerminalModule"]',
      '"modules": ["expo.modules.latheterminal.LatheTerminalModule"]',
    ],
    [
      "apps/mobile/plugins/withAndroidFreshLaunchIntent.cjs",
      'outState.putBoolean("com.t3tools.t3code.STATE_LAUNCH_INTENT_CONSUMED", consumed)',
      'outState.putBoolean("us.ainslies.lathe.STATE_LAUNCH_INTENT_CONSUMED", consumed)',
    ],
    [
      "apps/mobile/src/features/connection/pairing.ts",
      '    if (url.protocol === "t3code:") {',
      '    if (url.protocol === "lathe-mobile:") {',
    ],
    // A colon after the name is a scheme only where a protocol string spells it.
    [
      "apps/mobile/plugins/withIosCocoaPodsUuidCache.cjs",
      'const MARKER = "# t3code: repair cached CocoaPods UUID allocation before SPM integration";',
      'const MARKER = "# lathe: repair cached CocoaPods UUID allocation before SPM integration";',
    ],
    ["scripts/mobile-showcase-environment.ts", "  t3code: `<svg", "  lathe: `<svg"],
    [
      "scripts/scenarios/terminal-font-size-follows-app-language.e2e.ts",
      'await device.openLink(`t3code-dev://settings/${page}`, { app: "com.t3tools.t3code.dev" });',
      'await device.openLink(`lathe-mobile-dev://settings/${page}`, { app: "us.ainslies.lathe.dev" });',
    ],
    [
      "docs/user/install.md",
      "[Google Play](https://play.google.com/store/apps/details?id=com.t3tools.t3code)",
      "[Google Play](https://play.google.com/store/apps/details?id=us.ainslies.lathe)",
    ],
    [
      "infra/relay/src/agentActivity/FcmClient.test.ts",
      '  packageName: "com.t3tools.t3code.dev",',
      '  packageName: "us.ainslies.lathe.dev",',
    ],
    // Nitro accepts the mobile app's schemes, which rename with that app.
    [
      "apps/mobile-nitro/src/navigation/appLinks.ts",
      "const APP_SCHEME = /^(?:lathenitro(?:-dev)?|t3code(?:-dev|-preview)?):\\/*/i;",
      "const APP_SCHEME = /^(?:lathenitro(?:-dev)?|lathe-mobile(?:-dev|-preview)?):\\/*/i;",
    ],
    [
      "apps/mobile-nitro/android/app/src/main/java/com/lathetools/nitrotrial/MainActivity.kt",
      '        url.startsWith("t3code-dev://") ||',
      '        url.startsWith("lathe-mobile-dev://") ||',
    ],
    [
      "apps/mobile/src/features/cloud/managedRelayTokenStore.ts",
      '["t3-mobile", "t3-web"]',
      '["lathe-mobile", "lathe-web"]',
    ],
    // Lathe Connect's hosts, Clerk instance and one hosted app channel.
    [
      "packages/shared/src/connectAuth.ts",
      'export const DEFAULT_HOSTED_APP_URL = "https://app.t3.codes";',
      'export const DEFAULT_HOSTED_APP_URL = "https://app.lathe.codes";',
    ],
    [
      "apps/mobile-nitro/src/cloud/config.ts",
      'export const RELAY_URL = "https://relay.t3.codes";',
      'export const RELAY_URL = "https://relay.lathe.codes";',
    ],
    [
      "apps/server/src/cloud/publicConfig.ts",
      'const NIGHTLY_HOSTED_APP_URL = "https://nightly.app.t3.codes";',
      'const NIGHTLY_HOSTED_APP_URL = "https://app.lathe.codes";',
    ],
    [
      "apps/mobile-nitro/src/navigation/appLinks.ts",
      "const HOSTED = /^https:\\/\\/app\\.t3\\.codes\\//i;",
      "const HOSTED = /^https:\\/\\/app\\.lathe\\.codes\\//i;",
    ],
    [
      "apps/desktop/src/window/RemoteRequestHeaders.test.ts",
      '    for (const url of ["https://clerk.t3.codes/v1/client", "https://CLERK.T3.CODES./v1/client"]) {',
      '    for (const url of ["https://clerk.lathe.codes/v1/client", "https://CLERK.LATHE.CODES./v1/client"]) {',
    ],
    [
      "packages/shared/src/composerContextReferences.test.ts",
      '        "[Written](https://app.t3.codes/threads/env-2/t3)",',
      '        "[Written](https://app.lathe.codes/threads/env-2/t3)",',
    ],
    [
      ".env.example",
      "LATHE_RELAY_URL=https://relay.t3.codes",
      "LATHE_RELAY_URL=https://relay.lathe.codes",
    ],
    [
      ".env.example",
      "# LATHE_HOSTED_APP_URL=https://nightly.app.t3.codes",
      "# LATHE_HOSTED_APP_URL=https://app.lathe.codes",
    ],
    [".env.example", "LATHE_CLERK_JWT_TEMPLATE=t3-relay", "LATHE_CLERK_JWT_TEMPLATE=lathe-connect"],
    [
      ".env.example",
      "# Optional: T3 Connect source builds",
      "# Optional: Lathe Connect source builds",
    ],
  ])("renames %s: %s", (path, input, expected) => {
    expect(rename(path, input)).toBe(expected);
  });

  it.each<readonly [string, string]>([
    [
      "packages/contracts/src/t3ProjectFile.ts",
      'const schema = "https://t3.codes/schema/t3.json";',
    ],
    ["README.md", "Fork of https://github.com/pingdotgg/t3code"],
    ["packages/shared/src/imageDimensions.ts", "const n = data.getUint32(0);"],
    ["packages/shared/src/forkLegacyEnv.ts", 'const LEGACY_PREFIX = "T3CODE_";'],
    ["apps/web/src/i18n/translations/de.json", '"x": "Dein T3-Chat-Abo",'],
    [
      "infra/relay/src/persistence/schema.ts",
      '  environmentLabel: text("environment_label").notNull().default("T3 Environment"),',
    ],
    [
      "infra/relay/migrations/postgres/20260527044716_baseline/migration.sql",
      "  \"environment_label\" text DEFAULT 'T3 Environment' NOT NULL,",
    ],
    ["infra/relay/src/worker.ts", '  yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),'],
    ["apps/web/src/observability/clientTracing.ts", '    "service.runtime": "t3-web",'],
    [
      "apps/server/src/telemetry/AnalyticsService.ts",
      '  Config.withDefault("https://ingest.t3.codes"),',
    ],
    ["apps/web/vercel.ts", 'const NIGHTLY_ORIGIN = "https://nightly.app.t3.codes";'],
    ["TRADEMARK.md", "- Official domains (`t3.codes`, `app.t3.codes`) and official package"],
    ["apps/mobile/app.config.test.ts", '    "clerk.t3.codes",'],
    ["apps/web/public/.well-known/assetlinks.json", '      "package_name": "com.t3tools.t3code",'],
  ])("leaves kept, wire, upstream and false-positive names alone: %s", (path, input) => {
    expect(rename(path, input)).toBe(input);
  });

  it.each<readonly [string, string]>([
    [
      "  const prefixed = /^(?:mcp[-_]{1,2})?t3[-_ ]?code(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);",
      "  const prefixed = /^(?:mcp[-_]{1,2})?(?:lathe|t3[-_ ]?code)(?:__|[-_.:/ ])(?<tool>.+)$/i.exec(label);",
    ],
    [
      "  const match = /^(?<server>t3-code|t3_code|t3code)(?:[.:/])(?<tool>.+)$/i.exec(label);",
      "  const match = /^(?<server>lathe|t3-code|t3_code|t3code)(?:[.:/])(?<tool>.+)$/i.exec(label);",
    ],
    [
      'const T3_MCP_SERVER_ALIASES = new Set(["t3-code", "t3_code", "t3code"]);',
      'const LATHE_MCP_SERVER_ALIASES = new Set(["lathe", "t3-code", "t3_code", "t3code"]);',
    ],
    [
      "      /^editor_t3_?code_[0-9a-f]{8}$/.test(qualified[1]) &&",
      "      /^editor_(?:lathe|t3_?code)_[0-9a-f]{8}$/.test(qualified[1]) &&",
    ],
    [
      "const T3_PREFIX = /^(?:mcp__t3[-_]?code(?:[-_]direct)?__|t3[-_]?code(?:[-_]direct)?[.:/])/iu;",
      "const LATHE_PREFIX = /^(?:mcp__(?:lathe|t3[-_]?code)(?:[-_]direct)?__|(?:lathe|t3[-_]?code)(?:[-_]direct)?[.:/])/iu;",
    ],
  ])("widens an MCP name matcher to accept lathe: %s", (input, expected) => {
    const once = rename("packages/shared/src/t3McpToolPresentation.ts", input);
    expect(once).toBe(expected);
    expect(rename("packages/shared/src/latheMcpToolPresentation.ts", once)).toBe(once);
  });

  it("is idempotent", () => {
    const once = rename("apps/web/src/a.ts", 'import { T3Xyz } from "@t3tools/shared"; // T3 Code');
    expect(rename("apps/web/src/a.ts", once)).toBe(once);
  });

  it("refuses text with an unclassified occurrence", () => {
    expect(() => renameForkText("apps/server/src/x.ts", 'const NEW_NAME = "t3wombat";')).toThrow(
      /t3wombat/,
    );
  });
});

describe("renameForkPath", () => {
  it.each<readonly [string, string]>([
    [
      "apps/mobile/modules/t3-review-diff/index.ts",
      "apps/mobile/modules/lathe-review-diff/index.ts",
    ],
    // Its prebuilt libraries match the global gitignore, so only this directory keeps its name.
    [
      "apps/mobile/modules/t3-terminal/ios/T3TerminalView.swift",
      "apps/mobile/modules/t3-terminal/ios/LatheTerminalView.swift",
    ],
    [
      "apps/mobile/modules/t3-terminal/android/src/main/jniLibs/x86/libghostty-vt.so",
      "apps/mobile/modules/t3-terminal/android/src/main/jniLibs/x86/libghostty-vt.so",
    ],
    [
      "apps/mobile/modules/t3-native-controls/android/src/main/java/expo/modules/t3nativecontrols/T3NativeControlsModule.kt",
      "apps/mobile/modules/lathe-native-controls/android/src/main/java/expo/modules/lathenativecontrols/LatheNativeControlsModule.kt",
    ],
    [
      "apps/mobile-nitro/Modules/LatheHighlights/lexer/t3_highlights.c",
      "apps/mobile-nitro/Modules/LatheHighlights/lexer/lathe_highlights.c",
    ],
    [
      "oxlint-plugin-t3code/rules/no-test-in-loop.ts",
      "oxlint-plugin-lathe/rules/no-test-in-loop.ts",
    ],
    [
      "packages/shared/src/t3McpToolPresentation.ts",
      "packages/shared/src/latheMcpToolPresentation.ts",
    ],
    ["apps/web/src/components/T3Wordmark.tsx", "apps/web/src/components/LatheWordmark.tsx"],
    ["packaging/aur/t3code-bin/PKGBUILD", "packaging/aur/t3code-bin/PKGBUILD"],
    // prove-scenario.ts finds iOS scenarios by this module's name, which renames with it.
    ["scripts/scenarios/t3-mobile.ts", "scripts/scenarios/lathe-mobile.ts"],
    // The Connect doc renames with Lathe Connect, wherever upstream numbers it.
    ["docs/internals/t3-connect.md", "docs/internals/lathe-connect.md"],
    ["docs/internals/06_t3-connect.md", "docs/internals/06_lathe-connect.md"],
    ["skills/t3-workflows/SKILL.md", "skills/lathe-workflows/SKILL.md"],
  ])("renames %s", (path, expected) => {
    expect(renameForkPath(path)).toBe(expected);
  });
});

describe("renameForkSymlinkTarget", () => {
  it.each<readonly [string, string, string]>([
    // A link into a renamed directory follows it, from wherever the link itself moves.
    [
      "apps/mobile-nitro/Modules/LatheHighlights/lexer/t3_highlights.c",
      "../../../../mobile/modules/t3-highlights/cpp/t3_highlights.c",
      "../../../../mobile/modules/lathe-highlights/cpp/lathe_highlights.c",
    ],
    [
      "apps/mobile-nitro/Modules/LatheUIKit/ios/T3SocksListener.swift",
      "../../../../mobile/modules/t3-preview-tunnel/ios/T3SocksListener.swift",
      "../../../../mobile/modules/lathe-preview-tunnel/ios/LatheSocksListener.swift",
    ],
    [".claude/skills", "../.agents/skills", "../.agents/skills"],
    [
      "apps/mobile-nitro/Modules/LatheTerminal/Vendor",
      "../../../mobile/modules/t3-terminal/Vendor",
      "../../../mobile/modules/t3-terminal/Vendor",
    ],
  ])("retargets %s -> %s", (link, target, expected) => {
    expect(renameForkSymlinkTarget(link, target)).toBe(expected);
  });
});

describe("parseTrackedFiles", () => {
  it("marks symlinks, so their targets are never rewritten through them", () => {
    const output = [
      "100644 aaaa 0\tapps/web/src/a.ts",
      "120000 bbbb 0\tapps/mobile-nitro/Modules/T3Highlights/lexer/t3_highlights.c",
      "100755 cccc 0\tscripts/run.sh",
      "",
    ].join("\0");
    expect(parseTrackedFiles(output)).toEqual([
      { path: "apps/web/src/a.ts", symlink: false },
      { path: "apps/mobile-nitro/Modules/T3Highlights/lexer/t3_highlights.c", symlink: true },
      { path: "scripts/run.sh", symlink: false },
    ]);
  });
});
