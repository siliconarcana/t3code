import { describe, expect, it } from "vite-plus/test";

import {
  classifyRenameOccurrence,
  findRenameOccurrences,
  FORK_RENAME_RULES,
  type RenameClass,
} from "./forkRenameRules.ts";

/** The class of the first t3 hit on `line` in a file at `path`. */
const classOf = (path: string, line: string): RenameClass | "unclassified" => {
  const [occurrence] = findRenameOccurrences(path, line);
  if (!occurrence) throw new Error(`no t3 in ${line}`);
  return classifyRenameOccurrence(FORK_RENAME_RULES, occurrence)?.class ?? "unclassified";
};

describe("findRenameOccurrences", () => {
  it("finds every hit, including two inside one token", () => {
    const hits = findRenameOccurrences(
      "a.ts",
      'import x from "@t3tools/t3-terminal";\nconst y = 1;',
    );
    expect(hits.map((hit) => [hit.token, hit.offset])).toEqual([
      ["@t3tools/t3-terminal", 1],
      ["@t3tools/t3-terminal", 9],
    ]);
  });
});

describe("FORK_RENAME_RULES", () => {
  it.each<readonly [string, string, RenameClass]>([
    ["packages/shared/src/imageDimensions.ts", "const n = data.getUint32(0);", "false-positive"],
    ["apps/web/src/a.ts", 'import { X } from "@t3tools/contracts";', "identifier"],
    ["apps/web/src/a.tsx", "export function T3ComposerEditorView() {}", "identifier"],
    ["apps/web/src/a.ts", 'const message = "Restart T3 Code?";', "display"],
    [
      "apps/server/src/device/ExpoApi.graphql.ts",
      "export const T3CreateEasSimulatorSessionDeviceRunSessionDeviceRunSessionMutation = Schema.Struct({",
      "identifier",
    ],
    [
      "apps/web/src/components/clerk/T3ConnectUserProfilePage.tsx",
      "  make it available through T3\n  Connect.",
      "display",
    ],
    ["apps/web/src/a.tsx", "  Linked through T3\n  Chat.", "upstream-reference"],
    [
      "apps/web/src/components/settings/SettingsPanels.tsx",
      "  Lathe Connect and the other T3 services it uses follow T3 Tools' privacy policy.",
      "upstream-reference",
    ],
    ["apps/web/src/a.tsx", "  Open a T3\n  thread.", "display"],
    ["apps/server/src/cli/config.ts", 'Config.String("T3CODE_HOME")', "persisted"],
    ["scripts/build-desktop-artifact.ts", "process.env.T3CODE_DESKTOP_PLATFORM", "identifier"],
    [
      "apps/server/scripts/dev-replay-agent.ts",
      '          agentInfo: { name: "t3-dev-replay", version: "1" },',
      "identifier",
    ],
    ["apps/server/src/process/agentScope.ts", 'const S = "app-t3code.slice";', "identifier"],
    [
      "apps/server/src/cloud/serviceProtection.test.ts",
      '        "/home/theo/.config/systemd/user.conf.d/90-t3code-protect.conf",',
      "identifier",
    ],
    ["apps/server/src/process/agentScope.test.ts", '            "app-t3code.slice",', "identifier"],
    [
      "apps/server/src/orchestration-v2/ProviderTurnStartService.test.ts",
      '            expect(yield* branchConfig("t3-merge-base")).toBe(expected.base);',
      "kept",
    ],
    [
      "apps/web/src/components/sidebar/updateEverythingRun.test.ts",
      'const KEY = "t3code:update-everything-result:v1";',
      "identifier",
    ],
    [
      "packages/shared/src/remote.ts",
      "  `t3code://pair?${new URLSearchParams([[PAIRING_APP_LINK_PARAM, pairingUrl]])}`;",
      "upstream-reference",
    ],
    ["evals/mcp-tool-use/run.ts", "  const t3 = visibleT3Tools(options);", "identifier"],
    [
      "evals/mcp-tool-use/run.ts",
      "    ...t3.filter((tool) => !alwaysLoaded.has(tool.name)).map((tool) => tool.name),",
      "identifier",
    ],
    ["evals/mcp-tool-use/secret-grading.ts", 'const SECRET = "T3SECRET";', "identifier"],
    ["scripts/install.sh", '    t3_cwd="$(pwd -P && printf .)"', "identifier"],
    ["scripts/install.sh", 'case "$t3_home" in', "identifier"],
    [
      "packages/shared/src/threadLinks.test.ts",
      "      /^https:\\/\\/preview\\.t3\\.codes\\/threads\\//,",
      "identifier",
    ],
    [
      "packages/shared/src/composerContextReferences.test.ts",
      '        reference("env-2", "t3", "Written"),',
      "kept",
    ],
    [
      "packages/shared/src/composerContextReferences.test.ts",
      '        "[Written](https://app.t3.codes/threads/env-2/t3)",',
      "identifier",
    ],
    ["scripts/install.sh", '    t3_home="${t3_cwd%??}/$t3_home"', "identifier"],
    [
      "apps/mobile/src/components/ui/x.ts",
      '  if (dark && (!card || themeId === "t3-code")) {',
      "kept",
    ],
    [
      "apps/mobile/src/features/x.test.ts",
      '    const themeIds = { light: "t3-code", dark: "t3-code" } as const;',
      "kept",
    ],
    ["packages/contracts/src/auth.ts", 'export const ID = "t3code-peer-link";', "wire-peer"],
    [
      "apps/desktop/src/app/DesktopLifecycle.test.ts",
      '          "T3CODE://pair?token=spent",',
      "identifier",
    ],
    [
      "packages/shared/src/t3McpToolPresentation.ts",
      "    /^(?<server>t3[-_]code[-_]direct|t3-code)(?:[.:/])(?<tool>.+)$/i.exec(",
      "agent-facing",
    ],
    [
      "apps/server/src/cliCompileCache.test.ts",
      '      `CACHE=${root}/cache/t3code/compile-cache`.replaceAll("\\\\", "/"),',
      "identifier",
    ],
    [
      "apps/desktop/src/menuBar/menuBarSources.ts",
      '  if (profile?._tag === "BearerConnectionProfile" && profile.authorization === "t3-connect") {',
      "kept",
    ],
    [
      "apps/desktop/src/menuBar/menuBarSources.test.ts",
      '          bearerProfile("t3-connect"),',
      "kept",
    ],
    [
      "packages/shared/src/managedPolicyFile.ts",
      '      return "/etc/t3code/policy.json";',
      "identifier",
    ],
    [
      "packages/shared/src/managedPolicyFile.ts",
      '      return "/Library/Application Support/T3Code/policy.json";',
      "identifier",
    ],
    ["packages/shared/src/managedPolicyFile.ts", 'open({ library: "t3-advapi32" });', "identifier"],
    [
      "scripts/check-changed.ts",
      '  files.includes("docs/user/t3-connect-troubleshooting.md")',
      "identifier",
    ],
    [
      "scripts/profile-startup-modules.mjs",
      'const key = "__t3codeStartupModuleProfiler";',
      "identifier",
    ],
    [
      "apps/server/src/telemetry/ProviderUsageAnalytics.ts",
      '  if (origin.subagent) return "t3_child";',
      "wire-peer",
    ],
    ["apps/server/src/mcp/McpInvocationContext.ts", 'const H = "t3-mode-limit";', "wire-peer"],
    [
      "packages/contracts/src/relay.ts",
      'HttpApiEndpoint.get("getLink", "/v1/client/t3chat-link", {',
      "wire-peer",
    ],
    [
      "apps/web/src/components/cloud/TunnelUsage.tsx",
      'export const T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription";',
      "wire-peer",
    ],
    [
      "packages/contracts/src/relay.ts",
      "export class RelayT3ChatLink extends Schema.Class<RelayT3ChatLink>(",
      "wire-peer",
    ],
    ["apps/web/src/components/clerk/x.tsx", "                        t3.chat", "wire-peer"],
    ["docs/user/faq.md", "[More](./remote-access.md#more-machines-with-t3-chat)", "wire-peer"],
    [
      "apps/web/src/components/clerk/useT3ChatLink.ts",
      "export function useT3ChatLink() {",
      "wire-peer",
    ],
    ["scripts/build-npm-launcher.ts", "    t3code: { databaseMigration },", "kept"],
    [
      "scripts/build-npm-launcher.ts",
      "/** `t3code` is read back by npmReleaseDatabaseMigration. */",
      "kept",
    ],
    [
      "evals/mcp-tool-use/run.ts",
      '  if (content.includes("<t3_code_")) return [];',
      "agent-facing",
    ],
    [
      "packages/shared/src/assistantCitations.ts",
      'const CITATION_PROTOCOL = "t3-citation:";',
      "persisted",
    ],
    ["apps/server/src/x.ts", 'headers["x-t3-relay-delivery-id"]', "identifier"],
    ["apps/server/src/x.ts", "const total = allT3.processStarts;", "wire-peer"],
    [
      "packages/contracts/src/t3ProjectFile.ts",
      'export const T3_PROJECT_FILE_NAME = "t3.json";',
      "persisted",
    ],
    [
      "packages/contracts/src/t3ProjectFile.ts",
      'const schema = "https://t3.codes/schema/t3.json";',
      "kept",
    ],
    ["apps/server/src/x.ts", '"mcp__t3-code__t3_thread_list",', "agent-facing"],
    ["apps/server/src/x.ts", "  t3_mcp_servers_read: McpToolAccess.reads(() =>", "agent-facing"],
    [
      "apps/server/src/speech/SpeechService.test.ts",
      '        { term: "T3 Code", aliases: [] },',
      "kept",
    ],
    [
      "apps/server/src/speech/SpeechService.test.ts",
      '      "Open T3 Code and VSCode. I use iOS, not VSCODE or VSCODE\'s.";',
      "kept",
    ],
    [
      "apps/web/src/markdown-clipboard.browser.test.ts",
      '"See https://T3.CODES/docs, https://t3.codes:443/docs, http://t3.codes:80/docs."',
      "upstream-reference",
    ],
    [
      "packages/contracts/src/orchestrationV2.ts",
      'export const WORKSPACE_MISSING_ERROR_CODE = "t3_workspace_missing";',
      "wire-peer",
    ],
    ["scripts/scenarios/a.e2e.ts", "    t3.trackProject(projectId);", "identifier"],
    [
      "scripts/scenarios/a.e2e.ts",
      "    await expect(row.getByText(/^t3\\//)).toBeVisible();",
      "identifier",
    ],
    [
      "apps/web/src/components/files/EpubNarration.tsx",
      '    el.classList.remove("t3-epub-narration-active");',
      "identifier",
    ],
    [
      "apps/web/src/components/files/epubSource.ts",
      '  ? ".t3-epub-narration-active{outline:2px solid}"',
      "identifier",
    ],
    [
      "apps/web/src/epubPreviewMain.tsx",
      'const root = document.getElementById("t3-epub-preview");',
      "identifier",
    ],
    [
      "apps/server/src/peer/handoff/HandoffGit.ts",
      "const p = path.join(gitDir, `t3-handoff-index-${id}`);",
      "identifier",
    ],
    [
      "apps/server/src/workspace/restoreMissingWorktree.ts",
      'const PENDING_SUBMODULES_MARK = "t3-submodules-pending";',
      "identifier",
    ],
    [
      "apps/web/src/lib/diffRendering.ts",
      "const name = `t3-syntax-${theme}-${hash}`;",
      "identifier",
    ],
    [
      "scripts/metrics/web/client-metrics.ts",
      'const root = path.join(home, ".cache", "t3-client-metrics");',
      "identifier",
    ],
    [
      "packages/provider-opencode/src/server/v2/adapter.ts",
      "  return `t3u-${Hex.encode(digest).slice(0, 8)}`;",
      "identifier",
    ],
    [
      "apps/server/src/x.test.ts",
      '  { action: "t3u-*", resource: "*", effect: "deny" },',
      "identifier",
    ],
    ["native/resource-monitor/src/main.rs", "fn t3_process_identities(", "identifier"],
    [
      "packages/shared/src/observability.ts",
      'const ROUTINE_ATTRIBUTE = "t3.trace.routine";',
      "identifier",
    ],
    [
      "scripts/metrics/core/run.ts",
      "const COMPETING = /^(node|node-MainThread|t3|claude|codex|vite|pnpm)/;",
      "identifier",
    ],
    [
      "apps/web/src/i18n/translations/sv.json",
      '  "k": "Det här uppdaterar inte ett installerat t3-kommando."',
      "display",
    ],
    [
      "apps/web/src/components/settings/sidebarRowPreviewThreads.ts",
      '  "t3/mobile-workflows",',
      "display",
    ],
    ["packages/shared/src/mcpApp.ts", 'export const MCP_APP_OUTPUT_KEY = "t3McpApp";', "kept"],
    // Tokens never include quotes, so these quoted literals must still match their rules.
    [
      "packages/client-runtime/src/connection/catalog.ts",
      'authorization: Schema.optionalKey(Schema.Literal("t3-connect")),',
      "kept",
    ],
    ["apps/server/src/cli/config.ts", 'Config.String("T3CODE_PORT")', "persisted"],
    ["packages/shared/src/forkLegacyEnv.ts", 'const LEGACY_PREFIX = "T3CODE_";', "kept"],
    [
      "apps/server/src/provider/ProviderCredentialStore.ts",
      'binding: { owner: "t3" as const, key },',
      "wire-peer",
    ],
    ["README.md", "Fork of https://github.com/pingdotgg/t3code", "upstream-reference"],
    ["infra/iris/site/index.html", "        open source T3 Code project.", "upstream-reference"],
    // Dotted uses of kept names keep them too.
    ["apps/web/src/a.tsx", "const all = snapshot?.groups.allT3;", "wire-peer"],
    ["apps/server/src/a.ts", "t3CodeVersion: packageJson.version,", "wire-peer"],
    ["packages/provider-cursor/src/server/auth.ts", 'credentialOwner: "t3" as const,', "wire-peer"],
    [
      "packages/provider-core/src/server/auth.ts",
      'readonly owner: "provider" | "t3";',
      "wire-peer",
    ],
    ["apps/server/src/provider/model-manifest.json", '"t3CodeRange": ">=0.0.44",', "kept"],
    ["apps/server/src/provider/x.ts", "satisfies(version, entry.t3CodeRange)", "kept"],
    ["scripts/install.test.ts", 'pack(root, "legacy", { t3: "t3 v1.2.3" })', "kept"],
    // Fuzzy-match samples stay as upstream wrote them, so names and queries still match.
    [
      "packages/client-runtime/src/state/filesystem.test.ts",
      'expect(names("t3c")).toEqual([]);',
      "upstream-reference",
    ],
    [
      "packages/shared/src/speech.test.ts",
      'hints: ["  T3   Code ", "t3 code"],',
      "upstream-reference",
    ],
    ["apps/web/src/projectIconOptions.test.ts", '      ["T3", true],', "upstream-reference"],
    // DOM attributes and the approvals file follow the renamed preview code.
    [
      "apps/desktop/src/preview/PickPreload.test.ts",
      'getAttribute("data-t3code-annotation-tool")',
      "identifier",
    ],
    [
      "apps/desktop/src/preview/BrowserSession.test.ts",
      "`${dir}/t3code-certificate-approvals.json`",
      "identifier",
    ],
    // The AUR release test runs upstream's kept packaging, so it keeps upstream's names.
    ["scripts/aur-release.test.ts", "const prefix = `T3-Code-${version}`;", "upstream-reference"],
    // A Windows task name follows serviceTaskName; the repository name beside it stays.
    [
      "apps/server/src/cloud/bootService.test.ts",
      '        "schtasks /Run /TN t3code-PC-theo",',
      "identifier",
    ],
    [
      "apps/server/src/cloud/bootService.test.ts",
      'path.join(home, "Local", "t3code")',
      "upstream-reference",
    ],
    // The server's install tests follow the renamed launcher, unlike scripts/install.test.ts.
    [
      "apps/server/src/cli/install.test.ts",
      '  return { link: path.join(binDir, "t3") };',
      "display",
    ],
    [
      "apps/server/src/cli/uninstall.test.ts",
      'const exe = path.join(versionsDir, "1.0.0/t3");',
      "identifier",
    ],
    // apps/mobile takes Lathe names like the rest of the fork.
    ["apps/mobile/src/lib/a.ts", 'import { T3_PROJECT_FILE_NAME } from "x";', "identifier"],
    [
      "apps/marketing/src/pages/schema/t3.json.ts",
      'import { buildT3ProjectFileJsonSchema } from "@t3tools/shared/t3ProjectFile";',
      "identifier",
    ],
    ["apps/mobile/src/lib/a.ts", "  resolveT3McpToolPresentation,", "identifier"],
    ["apps/mobile/src/a.tsx", ') : presentation.attribution === "t3code" ? (', "identifier"],
    ["apps/mobile/src/a.tsx", "Sent by T3 Code", "display"],
    ["apps/mobile/src/a.tsx", 'if (props.icon === "t3-code") {', "agent-facing"],
    [
      "apps/mobile/src/a.tsx",
      'import { T3Wordmark } from "../../components/T3Wordmark";',
      "identifier",
    ],
    ["apps/mobile/src/a.tsx", '<Text className="font-t3-medium">', "identifier"],
    ["apps/mobile/app.config.ts", 'name: "T3 Code",', "display"],
    [
      "apps/mobile/src/features/review/nativeReviewDiffAdapter.test.ts",
      'createNativeReviewDiffTheme("dark", "t3-code", appTheme("t3-code", "dark"));',
      "kept",
    ],
    ["docs/operations/x.md", "defaults to dark appearance and the `t3-code` palette", "kept"],
    ["README.md", "brew install --cask t3-code", "upstream-reference"],
    ["vite.config.ts", '"apps/mobile/src/native/T3ComposerEditor.ios.tsx",', "identifier"],
    [
      "apps/mobile/scripts/permissions-service.test.ts",
      "// oxlint-disable-next-line t3code/no-global-process-runtime -- host Foundation.",
      "identifier",
    ],
    [
      "scripts/build-cli-archive.ts",
      '  const executableName = input.platform === "win" ? "t3.exe" : "t3";',
      "identifier",
    ],
    ["scripts/build-cli-archive.ts", '    "Invoke-TrustedSigning t3.exe",', "identifier"],
    [
      "scripts/build-cli-archive.ts",
      "  return `t3-${version}-${cliArchivePlatformKey(platform, arch)}`;",
      "kept",
    ],
    [
      "scripts/build-cli-archive.ts",
      " * Fork: the archive holds the executable as `lathe` and as `t3` (see",
      "kept",
    ],
    [
      "scripts/build-cli-archive.ts",
      "  const peOffset = view.getUint32(0x3c, true);",
      "false-positive",
    ],
    [
      ".github/scripts/relay-state-output.test.cjs",
      '"T3CODE_RELAY_CLIENT_OTLP_TRACES_URL=https://example.invalid/traces\\n" +',
      "upstream-reference",
    ],
    ["apps/web/src/lib/syntaxThemes.test.ts", '.toBe("t3-graphite-dark");', "identifier"],
    [
      "apps/server/src/cli/thread.ts",
      "      detail: `The server sent an unexpected ${tool} result. Update the t3 CLI to match the server.`,",
      "display",
    ],
    ["apps/server/src/cli/thread.ts", '      clientName: "t3-thread-cli",', "identifier"],
    ["apps/server/src/mcp/AcpMcpStdioBridge.ts", 'clientName: "t3-code-acp-cli" }', "wire-peer"],
    ["apps/server/src/mcp/AcpMcpStdioBridge.ts", "const id = `t3-cli-${nextId++}`;", "identifier"],
    ["apps/server/src/serviceLauncher.test.ts", '"t3_boot_service_unit=bad",', "kept"],
    ["apps/mobile/src/lib/projectIcon.test.ts", '["t3code", "T3", "teal"],', "kept"],
    [
      "packages/shared/src/paletteSearch.test.ts",
      'expect(rankTitles("t3coed", [thread("t3code perf audit")])).toEqual([',
      "upstream-reference",
    ],
    [
      "apps/mobile/src/lib/composerChipPresentation.test.ts",
      'const theme = getMobileThemeVariables("t3-code", "dark");',
      "kept",
    ],
    [
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "            T3",
      "upstream-reference",
    ],
    [
      "apps/server/src/vcs/GitVcsDriverCore.ts",
      "const key = (branch: string) => `branch.${branch}.t3-merge-base`;",
      "kept",
    ],
    ["apps/server/src/vcs/GitVcsDriverCore.test.ts", '"branch.feature.t3-merge-base-ref",', "kept"],
    [
      "apps/server/src/cloud/servicePreflight.ts",
      "install this exact CLI: `curl -fsSL https://t3.codes/install.sh | sh`.",
      "upstream-reference",
    ],
    [
      "packages/contracts/src/environmentHttp.ts",
      '  "this-device-cant-reach-t3-connect",',
      "display",
    ],
    [
      "apps/server/src/provider/userInputAttachments.test.ts",
      '            "Lantern\\t\\t37",',
      "false-positive",
    ],
    [
      "apps/desktop/src/app/DesktopCliShim.test.ts",
      '      shimPath: "C:\\\\Users\\\\José\\\\.t3\\\\bin\\\\t3.cmd",',
      "identifier",
    ],
    [
      "apps/web/src/components/CommandPalette.logic.test.ts",
      '    expect(search("t3", true)).toEqual([["Projects", ["t3code"]]]);',
      "upstream-reference",
    ],
    [
      ".task-cache.json",
      '  "endpoint": "https://t3-task-cache.pinglabs.workers.dev/projects/t3code"',
      "upstream-reference",
    ],
    [
      "infra/task-cache/src/resources.ts",
      '  return stage === "prod" ? "t3-task-cache" : `t3-task-cache-${stage}`;',
      "upstream-reference",
    ],
    [
      "infra/task-cache/src/telemetry.ts",
      "/* oxlint-disable t3code/no-global-process-runtime -- This bootstrap runs before dependencies are installed. */",
      "identifier",
    ],
    [
      ".github/actions/setup-ci-deps/action.yml",
      "        T3_TASK_CACHE_READ_TOKEN: ${{ inputs.task-cache-read-token }}",
      "upstream-reference",
    ],
    [
      "apps/server/src/mcp/toolkits/orchestrator/handlers.ts",
      "    t3_background_wait: McpToolAccess.actsAsCaller((input) =>",
      "agent-facing",
    ],
    [
      "apps/web/src/lib/readableSyntaxTheme.ts",
      'export const READABLE_LIGHT_THEME_NAME = "t3-light";',
      "identifier",
    ],
    [
      "apps/web/src/components/guest/GuestPage.tsx",
      'const AWAITING_ROWS_KEY = "t3:guest-awaiting-rows";',
      "identifier",
    ],
    [
      "packages/contracts/src/guestShare.ts",
      "export const guestSessionCookieName = (shareId: string) => `t3_guest_${shareId}`;",
      "identifier",
    ],
    [
      "oxlint-plugin-t3code/rules/react-effect-budget.ts",
      "const JUSTIFIED = /oxlint-disable-next-line[^\\n]*t3code\\/react-effect-budget\\s+--\\s*\\S/;",
      "identifier",
    ],
    [
      "packages/client-runtime/src/connection/diagnosis.ts",
      'return "the-host-runs-an-older-t3-code";',
      "display",
    ],
    [
      "apps/server/src/telemetry/AnalyticsService.ts",
      'Config.withDefault("https://ingest.t3.codes"),',
      "wire-peer",
    ],
    [
      "apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts",
      '            "mcp_servers.t3-code": {',
      "agent-facing",
    ],
    [
      "apps/server/src/observability/Metrics.ts",
      'Metric.gauge("t3_server_resident_bytes", {',
      "identifier",
    ],
    [
      "apps/server/src/resourceTelemetry/ProcessGroupMetrics.ts",
      'Metric.gauge("t3_process_group_cpu_percent", {',
      "identifier",
    ],
    [
      "apps/web/src/components/chat/threadFindActionBus.ts",
      'const THREAD_FIND_QUERY_EVENT = "t3:thread-find-query";',
      "identifier",
    ],
    [
      "apps/web/src/components/pullRequest/pullRequestDetail.logic.ts",
      'const KEY = "t3.pullRequests.recentDetails";',
      "identifier",
    ],
    [
      "apps/server/src/preview/ServerBrowserPage.ts",
      'worldName: "t3-preview-metrics",',
      "identifier",
    ],
    [
      "apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts",
      '["-c", SCRIPT, "t3-claude", options.command],',
      "identifier",
    ],
    [
      "apps/server/src/provider/CodexManagedTokenBroker.ts",
      "return { endpoint: `\\\\\\\\.\\\\pipe\\\\t3-token-${id}` };",
      "identifier",
    ],
    [
      "apps/server/src/process/agentScope.ts",
      'if (!unit.startsWith("t3code-")) return;',
      "identifier",
    ],
    ["apps/web/vite/warmBundledDev.ts", 'const ID = "t3code-startup-warmup";', "identifier"],
    [
      "scripts/seed-issue-21397.py",
      "NEW_DIR must not exist and must not be under the live ~/.t3. Then run the printed",
      "identifier",
    ],
    [
      "packages/shared/src/t3McpToolPresentation.ts",
      'const LEGACY_SERVER_ALIASES = new Set(["t3-code", "t3_code", "t3code"]);',
      "agent-facing",
    ],
    [
      "packages/shared/src/latheMcpToolPresentation.ts",
      'const LATHE_MCP_SERVER_ALIASES = new Set(["lathe", "t3-code", "t3_code", "t3code"]);',
      "kept",
    ],
    [
      "packages/provider-acp/src/server/runtimeModel.ts",
      "  if (/^t3[-_ ]?code$/i.test(id)) {",
      "agent-facing",
    ],
    [
      "packages/provider-acp/src/server/runtimeModel.ts",
      "  if (/^(?:lathe|t3[-_ ]?code)$/i.test(id)) {",
      "kept",
    ],

    [
      "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
      "// upstream's T3 Code (Alpha) directory",
      "kept",
    ],
    ["apps/mobile/src/a.ts", 'const href = "t3-context://v1/file/a";', "persisted"],
    [
      "apps/mobile/src/a.ts",
      "// oxlint-disable-next-line t3code/no-global-process-runtime",
      "identifier",
    ],
    [
      "packages/shared/src/composerContextClipboard.ts",
      'const ATTR = "data-t3-context-fragment";',
      "kept",
    ],
    [
      "apps/web/src/terminal/ghostty/runtime.ts",
      "        t3_write_pty: (terminal: number) => {",
      "kept",
    ],
    ["scripts/build-desktop-artifact.ts", '    name: "t3code",', "kept"],
    [
      "apps/desktop/src/snapShot/HyprlandSnapShot.test.ts",
      'hyprlandCaptureShortcut("com.t3tools.T3Code", "/home/test", directory);',
      "kept",
    ],
    [
      "apps/web/src/terminal/ghostty/runtimeAbi.test.ts",
      '"\\u001b]8;;https://t3.codes/docs\\u001b\\\\linked",',
      "upstream-reference",
    ],
    [
      "packages/ssh/src/tunnel.test.ts",
      'expect(script).toContain("for name in lathe t3; do");',
      "kept",
    ],
    // Upstream credit, its company, and what project sync imports from.
    [
      "scripts/build-desktop-artifact.ts",
      "copyright: `${name} is a fork of T3 Code by T3 Tools.`,",
      "upstream-reference",
    ],
    [
      "docs/user/telemetry.md",
      "To share usage data with T3 Tools, the makers of T3 Code, set it",
      "upstream-reference",
    ],
    [
      "apps/web/src/a.tsx",
      "Notices for tools used by T3 Code. T3 Tools publishes them.",
      "display",
    ],
    [
      "apps/web/src/components/settings/ProjectsSettings.tsx",
      "Sync from another T3 install",
      "upstream-reference",
    ],
    [
      "apps/web/src/i18n/translations/de.json",
      '  "991c30f5c20dfc22": "Sync from another T3 install",',
      "upstream-reference",
    ],
    [
      ".github/SECURITY.md",
      "affecting T3 Code or T3 Tools-operated infrastructure",
      "upstream-reference",
    ],
    // CLI archives keep their legacy names, and the directory inside keeps t3-*.
    ["scripts/fork-cli-release-assets.test.ts", '"t3-0.0.1-linux-x64.tar.gz"', "kept"],
    ["scripts/install.test.ts", "const stem = `t3-${version}-${key}`;", "kept"],
    ["scripts/lib/forkCliArchive.ts", " * Adds `t3` beside the signed `lathe`", "kept"],
    ["packages/shared/src/git.test.ts", 'isTemporaryWorktreeBranch("t3code/deadbeef")', "kept"],
    ["packages/shared/src/forkIdentity.test.ts", '  scheme: "t3code",', "kept"],
    ["packages/ssh/src/auth.test.ts", '      assert.equal(env.DISPLAY, "t3code");', "identifier"],
    [
      "apps/desktop/scripts/electron-launcher.test.mjs",
      '      "exec \x27/repo/Electron\x27 --t3code-dev-root=\x27/repo\x27",',
      "identifier",
    ],
    [
      "apps/server/src/orchestration-v2/ProjectCommands.test.ts",
      '    for (const text of ["T3", "é", "किखि"]) {',
      "kept",
    ],
    [
      "apps/server/src/vcs/VcsProjectConfig.test.ts",
      '      path.join(root, ".t3code"),',
      "upstream-reference",
    ],
    [
      "apps/server/src/project/RepositoryIdentityResolver.test.ts",
      'expect(identity?.owner).toBe("t3tools");',
      "upstream-reference",
    ],
    [
      "apps/server/src/orchestration-v2/testkit/fixtures/x/cursor_transcript.ndjson",
      '{"cwd":"/work/t3code"}',
      "identifier",
    ],
    [
      "apps/web/src/lib/openPullRequestLink.test.ts",
      'normalizeGitRemoteUrl("git@ssh.dev.azure.com:v3/T3Tools/Platform/T3Code");',
      "upstream-reference",
    ],
    [
      "packages/source-control-gitlab/src/server/GitLabCli.test.ts",
      '        "path=t3code",',
      "upstream-reference",
    ],
    // Upstream lines the fork replaced with FORK_IDENTITY, seen only on the mirror.
    [
      "apps/server/src/httpCors.ts",
      'export const ORIGINS = ["t3code://app", "t3code-dev://app"] as const;',
      "upstream-reference",
    ],
    [
      "apps/server/src/cli/invocation.ts",
      'const packageRoot = path.join(prefix, "lib/node_modules/t3");',
      "upstream-reference",
    ],
    [
      "apps/desktop/src/app/DesktopCliShim.ts",
      'export const MARKER = "Written by T3 Code: runs the bundled t3 CLI.";',
      "upstream-reference",
    ],
    [
      "packages/client-runtime/src/state/projectGrouping.test.ts",
      '      makeProject("first", "/work/t3code", { title: "t3code" }),',
      "upstream-reference",
    ],
    [
      "packages/shared/src/changeRequestUrl.test.ts",
      '      repository: "acme/platform/_git/t3code",',
      "upstream-reference",
    ],
    [
      "apps/desktop/scripts/electron-launcher.mjs",
      'const APP_PROTOCOL_SCHEMES = isDevelopment ? ["t3code-dev"] : ["t3code"];',
      "upstream-reference",
    ],
    [
      "apps/web/src/connection/storage.ts",
      'const DATABASE_NAME = "t3code:connection-runtime";',
      "kept",
    ],
    ["apps/web/src/connection/storage.ts", 'const PREFIX = "t3code:github-routing:";', "persisted"],
    ["apps/web/public/forkLegacyStorage.js", '    ["t3code:", "lathe:"],', "kept"],
    [
      "scripts/lib/forkCliArchive.test.ts",
      "assert.match(listing.stdout, /^l.* t3-1\\.2\\.3-linux-x64\\/t3 -> lathe$/m);",
      "kept",
    ],
    [
      "apps/server/src/orchestration-v2/Adapters/OpenCode2AdapterV2.test.ts",
      '          key: "t3-code",',
      "kept",
    ],
    [
      "packages/provider-pi/src/server/mcpExtensionSource.test.ts",
      '        "mcp__t3_code__orchestrator_capabilities",',
      "kept",
    ],
    [
      "packages/provider-pi/src/server/mcpExtensionSource.ts",
      '    const prefixes = ok ? ["mcp__t3-code__", "mcp__t3_code__"] : ["mcp__t3-code__"];',
      "agent-facing",
    ],
    [
      "apps/server/src/orchestration-v2/testkit/fixtures/x/codex_transcript.ndjson",
      '{"frame":{"params":{"clientInfo":{"name":"T3 Code","title":"T3 Code"}}}}',
      "wire-peer",
    ],
    [
      "apps/server/src/orchestration-v2/testkit/fixtures/x/codex_transcript.ndjson",
      '{"frame":{"params":{"clientInfo":{"name":"x"},"text":"You are running in T3 Code"}}}',
      "display",
    ],
    ["apps/web/src/lib/syntaxThemes.test.ts", '.toBe("t3-ember-light");', "identifier"],
    [
      "packages/ssh/src/tunnel.test.ts",
      'assert.include(launch, "mirror https://mirror.example/t3");',
      "identifier",
    ],
    [
      "packages/client-runtime/src/a.test.ts",
      'identity("github.com/me/t3code"),',
      "upstream-reference",
    ],
    [
      "apps/server/src/git/GitManager.test.ts",
      '            "binbandit/t3code": {',
      "upstream-reference",
    ],
    [
      "apps/web/src/a.test.ts",
      "git clone https://bitbucket.org/maria/t3code.git",
      "upstream-reference",
    ],
    [
      "apps/server/src/a.test.ts",
      "remote add origin git@github.com:julius/t3code.git",
      "upstream-reference",
    ],
    ["apps/web/src/a.test.ts", 'const root = "/Users/me/t3code";', "upstream-reference"],
    [
      "packaging/aur/t3code-bin/PKGBUILD",
      "MimeType=x-scheme-handler/t3code;",
      "upstream-reference",
    ],
    [
      "packages/shared/src/git.test.ts",
      '  it.each(["t3code", "t3code/"])("joins static prefix", () => {',
      "upstream-reference",
    ],
    ["packages/ssh/src/tunnel.test.ts", '    "exec "$T3_RUNTIME_DIR/lathe"",', "identifier"],
    [
      "packages/ssh/src/tunnel.test.ts",
      "      `tar -czf '${release}/t3-${archiveVersion}-${asset}'`,",
      "kept",
    ],
    [
      "scripts/build-desktop-artifact.test.ts",
      "              `release/t3-${backend}-snap-shot`,",
      "kept",
    ],
    [
      "scripts/build-desktop-artifact.test.ts",
      '      parseWslRuntimeArchiveMembers("./t3-1.2.3-linux-x64/t3\\r\\nt3-1.2.3-linux-x64/client/"),',
      "kept",
    ],
    [
      "packages/shared/src/providerAuthReturnUrl.test.ts",
      '    "t3code://app/welcome",',
      "upstream-reference",
    ],
    [
      "packages/client-runtime/src/promptLinks.test.ts",
      'findPromptLinkProject(projects, { owner: "me", name: "t3code" })',
      "upstream-reference",
    ],
    // Names upstream added after 337c5858c3.
    ["patches/@cursor__sdk@1.4.2.patch", "+var __t3m=__t3models.find(x)", "kept"],
    ["patches/@cursor__sdk@1.4.2.patch", " var T30,Y71;", "kept"],
    ["scripts/scenarios/a.e2e.ts", 'import { test, WEB } from "./t3.ts";', "identifier"],
    ["scripts/scenarios/a.e2e.ts", 'git("branch", "--list", "t3/*")', "identifier"],
    [
      "scripts/prove-scenario.ts",
      '  return source.includes("t3-mobile") ? "ios" : "web";',
      "identifier",
    ],
    ["scripts/e2e.config.ts", '        session: "t3-scenarios",', "identifier"],
    [
      "apps/desktop/src/preview/LoopbackTunnel.test.ts",
      '      refused ? { "x-t3-tunnel-port-refused": "1" } : {},',
      "wire-peer",
    ],
    ["apps/web/src/versionSkew.test.ts", '        kind: "t3-launcher",', "wire-peer"],
    [
      "packages/shared/src/mcpApp.ts",
      'export const MCP_APP_COLOR_SCHEME_PARAM = "t3-color-scheme";',
      "wire-peer",
    ],
    [
      "apps/server/src/mcp/McpInvocationContext.ts",
      'export const SENDER_THREAD_HEADER = "t3-sender-thread";',
      "wire-peer",
    ],
    [
      "apps/server/src/git/GitManager.ts",
      "const key = (branch: string) => `branch.${branch}.t3-pull-request`;",
      "kept",
    ],
    [
      "apps/server/src/vcs/GitVcsDriver.ts",
      'const HEAD_MARK_TRAILER = "T3-Head-Moved-At";',
      "kept",
    ],
    [
      "apps/server/src/provider/providerMaintenanceCommandCoordinator.ts",
      'const lockDirectory = () => NodePath.join(NodeOS.tmpdir(), "t3code-provider-updates");',
      "kept",
    ],
    [
      "apps/server/integration/TransferBudgetV2Fixture.integration.ts",
      '  canonicalKey: "github.com/t3/transfer-budget",',
      "kept",
    ],
    [
      "apps/web/src/components/issue/issueSavedViews.ts",
      '  storageKey: "t3.issues.savedViews",',
      "persisted",
    ],
    [
      "packages/shared/src/htmlRender.ts",
      'const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";',
      "kept",
    ],
    ["scripts/install.ps1", "  -match '^[^\\\\/]+\\\\t3\\.exe$'", "kept"],
    [
      "apps/server/src/mcp/toolkits/theme/tools.ts",
      'const ThemeReadTool = Tool.make("t3_theme_read", {',
      "agent-facing",
    ],
    [
      "packages/provider-acp/src/server/runtimeModel.ts",
      "      /^editor_t3_?code_[0-9a-f]{8}$/.test(qualified[1]) &&",
      "agent-facing",
    ],
    [
      "packages/provider-acp/src/server/runtimeModel.ts",
      "      /^editor_(?:lathe|t3_?code)_[0-9a-f]{8}$/.test(qualified[1]) &&",
      "kept",
    ],
    [
      "apps/web/src/components/mcp/mcpApps.ts",
      "        `hermes mcp add t3code --url ${url} --auth oauth`,",
      "agent-facing",
    ],
    [
      "apps/web/src/i18n/translations/en.json",
      '  "dac3e3eb509de945": "Run hermes mcp login t3code.",',
      "agent-facing",
    ],
    ["apps/server/scripts/dev-replay-agent.ts", 'const MCP_CALL = "t3/mcp_call";', "identifier"],
    [
      "apps/desktop/src/preview/BrowserSession.ts",
      'const CERTIFICATE_APPROVALS_FILE = "t3code-certificate-approvals.json";',
      "identifier",
    ],
    [
      "apps/desktop/src/shell/DesktopShellEnvironment.ts",
      "        !/^\\/tmp\\/\\.mount_T3-[^/]+(?:\\/|$)/u.test(entry),",
      "identifier",
    ],
    ["scripts/install.sh", "version_t3() {", "identifier"],
    [
      "apps/web/src/speech/pcmWorklet.ts",
      'registerProcessor("t3-pcm-capture", PcmCaptureProcessor);',
      "identifier",
    ],
    ["apps/server/src/vcs/GitVcsDriverCore.ts", '  prefix: "tmp_objdir-t3code-",', "identifier"],
    [
      "packages/provider-core/src/server/mcpSession.ts",
      'export const MCP_TOOL_EXPOSURE_HEADER = "t3-tool-exposure";',
      "identifier",
    ],
    ["scripts/install.sh", 'launcher_tmp="$(mktemp "${bin_dir}/.t3.XXXXXX")"', "identifier"],
    [
      "apps/server/src/project/ProjectSetupScriptRunner.ts",
      '  "let __t3c = $env.LAST_EXIT_CODE",',
      "identifier",
    ],
    [
      "apps/server/src/cli/uninstall.ts",
      "yield* Console.log(`Left ${launcher}: it no longer runs this t3.`);",
      "display",
    ],
    [
      "apps/web/src/i18n/translations/de.json",
      '  "26f98026953e6835": "{host} ist nicht mit deinem T3-Connect-Konto verknüpft",',
      "display",
    ],
    [
      "apps/web/src/i18n/translations/de.json",
      '  "43c211068ab48950": "Hol dir mehr Tunnel mit deinem T3-Chat-Abo (sorry!)",',
      "upstream-reference",
    ],
    [
      "apps/web/src/i18n/translations/de.json",
      '  "0a7ec36662b6eff7": "T3-Thread gestartet",',
      "display",
    ],
    [
      "apps/web/src/i18n/translations/sv.json",
      '  "2b067fba95e3312b": "T3:s systemavtryck",',
      "display",
    ],
    ["apps/web/src/i18n/translations/ko.json", '  "0767c794edea8f03": "t3 명령",', "display"],
    [
      "packages/client-runtime/src/work-log/t3ToolSentences.ts",
      '    "Create\\nCreating\\nCreated\\nT3 threads",',
      "display",
    ],
    [
      "apps/server/src/cli/invocation.ts",
      "const PINNED_RUNTIME_ENTRY = /^(.*)\\/runtime\\/versions\\/[^/]+\\/t3$/;",
      "upstream-reference",
    ],
    // Names upstream added between 22dcb0af5a and a76e554784.
    [
      "apps/server/src/mcp/toolkits/feedback/tools.ts",
      '  Tool.make("t3_feedback", {',
      "agent-facing",
    ],
    [
      "apps/server/src/mcp/toolkits/thread/handlers.ts",
      "  t3_submit_output: McpToolAccess.actsAsCaller((input) =>",
      "agent-facing",
    ],
    [
      "apps/server/src/workflows/workflowAgent.ts",
      "      : `Do not redo the work: call \\`t3_submit_output\\` again with a corrected result.`,",
      "agent-facing",
    ],
    [
      "apps/server/src/feedback/FeedbackTrace.ts",
      "  if (t3 !== undefined) return t3;",
      "identifier",
    ],
    [
      "apps/server/src/workflows/WorkflowRuntime.ts",
      "  const { Duration, Effect: effect, Schedule, ...t3 } = api;",
      "identifier",
    ],
    [
      "scripts/server-metrics.ts",
      "const COMPETING = /^(node|node-MainThread|t3|claude|codex|vite|pnpm)/;",
      "identifier",
    ],
    [
      "apps/server/src/workflows/WorkflowRuntime.ts",
      '        "T3.workflow was called after its file finished loading. Call it at the top of the file.",',
      "display",
    ],
    [
      "scripts/scenarios/workflow-run-title-keeps-whole-characters.e2e.ts",
      '    yield* T3.title("kept");',
      "display",
    ],
    [
      "evals/workflow-authoring/run.ts",
      '  values.skill ?? NodePath.resolve(import.meta.dirname, "../../skills/t3-workflows/SKILL.md");',
      "identifier",
    ],
    [".coderabbit.config.ts", '      files: "docs/internals/06_t3-connect.md",', "display"],
    [
      "docs/internals/06_t3-connect.md",
      "The relay signs the link with `T3CODE_LINK_SECRET`.",
      "wire-peer",
    ],
    ["docs/README.md", "- [06 · Connect](./internals/06_t3-connect.md)", "display"],
    // An absolute path elsewhere in the link's token is not the doc's name.
    [
      "docs/internals/iris-v2-architecture.md",
      "[x](file:///fast/code/t3code-fork/docs/internals/06_t3-connect.md)",
      "kept",
    ],
    // The persisted pairedOver literal keeps its name where a doc quotes it.
    [
      "docs/internals/06_t3-connect.md",
      '  marks the route `pairedOver: "t3-connect"` so a Connect sign-out removes it.',
      "kept",
    ],
    [".env.example", "# Optional: T3 Connect source builds", "display"],
    // Lathe deploys infra/relay as Lathe Connect, and Lathe clients and servers speak only to it.
    ["infra/relay/src/agentActivity/agentActivityAggregate.ts", '  title: "T3 Code",', "display"],
    ["infra/relay/src/monitoring.ts", '  name: "T3 Connect relay: links failing",', "display"],
    [
      "infra/relay/src/accounts/AccountEmails.ts",
      "  uninstall the app and delete the .t3 folder in your home folder.",
      "identifier",
    ],
    ["infra/relay/src/db.ts", '  name: "t3coderelay",', "identifier"],
    ["infra/relay/src/clientConfig.ts", "  T3CODE_RELAY_URL: config.url,", "identifier"],
    [
      "infra/relay/src/observability.ts",
      '  name: relayResourceNameForStage("t3-code-mobile-logs", stage),',
      "identifier",
    ],
    [
      "infra/relay/src/agentActivity/FcmDeliveries.ts",
      '  t3_kind: "agent_activity",',
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/LathePlatform/android/src/main/java/com/margelo/nitro/app/latheplatform/LatheFirebaseMessagingService.kt",
      '    if (message.data["t3_kind"] == "agent_activity") {',
      "identifier",
    ],
    [
      "infra/relay/src/monitoring.ts",
      "  `| where isnotempty(['resource.custom']['t3.client.surface'])`,",
      "identifier",
    ],
    ["infra/relay/src/accounts/AccountEmails.ts", 'const R = "privacy@t3.tools";', "display"],
    [".github/workflows/deploy-relay.yml", "  - --filter=t3code-relay...", "identifier"],
    [
      "docs/operations/02_connect-setup.md",
      'named `t3-relay` with `{ "aud": "t3-code-relay" }`',
      "identifier",
    ],
    [
      "apps/server/src/cloud/CloudLink.lifecycle.test.ts",
      '  typ: "t3-link-challenge+jwt",',
      "identifier",
    ],
    ["packages/shared/src/relayTracing.ts", '  "service.namespace": "t3code",', "identifier"],
    ["apps/server/src/cloud/relayTracing.ts", '  serviceName: "t3code-server",', "identifier"],
    // The relay keeps what it shares with upstream: T3 Chat, migrations, legal pages, hosts.
    [
      "infra/relay/src/persistence/schema.ts",
      '  environmentLabel: text("environment_label").notNull().default("T3 Environment"),',
      "kept",
    ],
    [
      "infra/relay/migrations/postgres/20260527044716_baseline/migration.sql",
      "  \"environment_label\" text DEFAULT 'T3 Environment' NOT NULL,",
      "kept",
    ],
    [
      "infra/relay/src/worker.ts",
      '  yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),',
      "wire-peer",
    ],
    [
      "infra/relay/src/t3chat/T3ChatAccounts.test.ts",
      '  url: "https://chat.example.test/api/t3code/link",',
      "wire-peer",
    ],
    [
      "infra/relay/src/environments/ManagedTunnelLimits.ts",
      "  // so a T3 Chat outage only blocks new environments.",
      "wire-peer",
    ],
    [
      "infra/relay/src/agentActivity/FcmClient.test.ts",
      '  packageName: "com.t3tools.t3code.dev",',
      "identifier",
    ],
    [
      "infra/relay/src/monitoring.ts",
      '  url startswith "https://relay.t3.codes/v1/environments/" and',
      "identifier",
    ],
    [
      "infra/relay/src/monitoring.ts",
      '  "https://github.com/pingdotgg/t3code/blob/main/docs/operations/05_relay-observability.md#alerts";',
      "upstream-reference",
    ],
    // The web's own trace upload names its runtime like the server's, not like a relay client id.
    [
      "apps/web/src/observability/clientTracing.ts",
      '    "service.runtime": "t3-web",',
      "wire-peer",
    ],
    // A + ends the token, so a JWT typ is classified by what follows it on the line.
    ["infra/iris/src/connect/ed25519.ts", 'export const X = "t3-env-link+jwt";', "identifier"],
    [
      "TRADEMARK.md",
      "For trademark permission requests, contact [legal@t3.tools](mailto:legal@t3.tools).",
      "upstream-reference",
    ],
    [
      "apps/web/deps/README.md",
      "To replace it, commit the change on `fork/t3-words`.",
      "upstream-reference",
    ],
    ["apps/desktop/src/speech/AppleSpeech.ts", '        "t3-apple-speech",', "identifier"],
    [
      "apps/desktop/src/backend/DesktopBackendRecovery.ts",
      'const directoryName = "t3code-backend-recovery";',
      "identifier",
    ],
    [
      "apps/desktop/src/backend/MacProcessAuditToken.ts",
      '    const library = "t3-macos-process-identity";',
      "identifier",
    ],
    [
      "apps/server/src/vcs/GitVcsDriverCore.ts",
      "      const copyPath = `${indexPath}.t3-refresh`;",
      "identifier",
    ],
    [
      "apps/web/src/markdown/wordsHast.ts",
      "      output = `> [!T3-INSIGHT-${nonce}-${lineIndex}]${ending}`;",
      "identifier",
    ],
    [
      "apps/web/src/markdown/wordsHast.ts",
      "    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,",
      "identifier",
    ],
    [
      "scripts/server-metrics.ts",
      "      marker: `«t3-bench-gone-${index}-${spelling}»`,",
      "identifier",
    ],
    [
      "scripts/server-metrics.ts",
      '    ["-c", "user.email=bench@t3.codes", "-c", "user.name=bench", "commit", "-qm", "init"],',
      "upstream-reference",
    ],
    [
      "scripts/server-metrics-report.ts",
      "      `load on ${cpus} CPUs, other node/T3/agent processes up to ${worstOther} cores`,",
      "display",
    ],
    [
      "packages/shared/src/desktopReadinessProof.ts",
      "  return Hex.encode(yield* mac.sign(key, utf8(`t3-desktop-readiness:${challenge}`)));",
      "identifier",
    ],
    [
      "packages/shared/src/mcpApp.ts",
      'export const MCP_APP_DOCUMENT_MESSAGE = "t3-mcp-app-document";',
      "wire-peer",
    ],
    [
      "packages/shared/src/mcpApp.ts",
      '  const bootstrap = `<script>host.postMessage({t3:${JSON.stringify(MCP_APP_DOCUMENT_MESSAGE)}},"*",[port.port2]);</script>`;',
      "wire-peer",
    ],
    [
      "apps/web/src/components/chat/mcpAppDocumentLink.ts",
      "        const port = event.data?.t3 === MCP_APP_DOCUMENT_MESSAGE ? (event.ports[0] ?? null) : null;",
      "wire-peer",
    ],
    [
      "packages/shared/src/model.ts",
      'export const DEFAULT_VARIANT_CHOICE_ID = "t3:default";',
      "kept",
    ],
    [
      "scripts/scenarios/terminal-latched-modifier-reads-selected.e2e.ts",
      "    await device.openLink(`t3code-dev://threads/${environment}/${threadId}/terminal`, {",
      "identifier",
    ],
    [
      "apps/server/src/workspace/TaskFolders.ts",
      "              T3_PROJECT_ROOT: taskFolder.projectRoot,",
      "persisted",
    ],
    [
      "apps/server/src/workspace/TaskFolders.ts",
      "              T3_WORKTREE_PROJECT_PATH: taskFolder.projectPath,",
      "persisted",
    ],
    [
      "docs/user/multi-repo-projects.md",
      '    "create": "(git worktree add \\"$T3_WORKTREE_PROJECT_PATH\\" \\"$T3_WORKTREE_BRANCH\\")"',
      "persisted",
    ],
    // A t3Tools field in a test follows the renamed code; it is not the t3tools repository owner.
    ["apps/server/src/feedback/FeedbackService.test.ts", "      t3Tools: [],", "identifier"],
    [
      "apps/server/src/vcs/remote.test.ts",
      '      expect(owner).toBe("t3tools");',
      "upstream-reference",
    ],
    // The scrubber skips values under three characters, so its two-letter sample stays t3.
    [
      "apps/server/src/feedback/scrubFeedback.test.ts",
      '      "t3 thread send failed for t3",',
      "upstream-reference",
    ],
    [
      "apps/server/src/feedback/scrubFeedback.test.ts",
      '      ["t3", "Bob", "x"],',
      "upstream-reference",
    ],
    [
      "apps/server/src/feedback/scrubFeedback.test.ts",
      '      "t3_feedback failed for t3 and [redacted], not bobcat",',
      "upstream-reference",
    ],
    // Rows that name tools without that sample still follow the renamed tools.
    [
      "apps/server/src/feedback/scrubFeedback.test.ts",
      '      "[redacted] t3_environment_preferences_update apps/server/src/persistence/Migrations/088",',
      "agent-facing",
    ],
    // A worktree's own state folder is Lathe's, whatever script the same line of a doc names.
    [
      "docs/operations/00_development.md",
      "Linked worktrees default to `<worktree>/.t3/userdata`; `vp run migrate-dev-db` moves an old one.",
      "display",
    ],
    [
      "scripts/migrate-dev-db.ts",
      '  const upstreamHome = path.join(home, ".t3", "userdata");',
      "kept",
    ],
    // A test names a storage key or a state folder as the renamed code does.
    [
      "apps/web/src/bootstrap.test.ts",
      '      createStorageStub({ "t3code:chunk-load-reloaded": import.meta.env.APP_VERSION }),',
      "identifier",
    ],
    [
      "apps/desktop/src/backend/DesktopBackendRecovery.test.ts",
      '    const records = path.join(appData, "t3code-backend-recovery");',
      "identifier",
    ],
    // Lathe Connect's hosts rename however a test spells their case.
    [
      "apps/desktop/src/window/RemoteRequestHeaders.test.ts",
      '      "https://CLERK.T3.CODES./v1/client",',
      "identifier",
    ],
    [
      "packages/shared/src/connectAuth.ts",
      'export const X = "https://app.t3.codes";',
      "identifier",
    ],
    ["apps/mobile-nitro/src/cloud/config.ts", 'const X = "https://relay.t3.codes";', "identifier"],
    [
      "apps/server/src/cloud/publicConfig.ts",
      'const X = "https://nightly.app.t3.codes";',
      "identifier",
    ],
    // Upstream's Vercel channels, its trademarks and a test's list of upstream identities stay.
    [
      "apps/web/vercel.ts",
      'const LATEST_ORIGIN = "https://latest.app.t3.codes";',
      "upstream-reference",
    ],
    ["apps/web/vercel.ts", 'const ROUTER_HOST = "app.t3.codes";', "upstream-reference"],
    ["TRADEMARK.md", "- Websites: [app.t3.codes](https://app.t3.codes)", "upstream-reference"],
    ["apps/mobile/app.config.test.ts", '    "app.t3.codes",', "upstream-reference"],
    ["infra/relay/src/x.ts", 'const RELAY = "https://relay.t3.codes";', "identifier"],
    // The older exported names stay persisted: both spellings are exported.
    ["apps/server/src/x.ts", "      T3CODE_PROJECT_ROOT: root,", "persisted"],
    // apps/mobile-nitro renames its own names, and every file that names them follows.
    ["apps/mobile-nitro/Modules/T3UIKit/Package.swift", 'let name = "T3UIKit"', "identifier"],
    ["apps/mobile-nitro/package.json", '    "app-t3uikit": "workspace:*",', "identifier"],
    [
      "apps/mobile-nitro/Modules/T3Terminal/nitro.json",
      '  "namespace": ["app", "t3terminal"],',
      "identifier",
    ],
    [
      "apps/mobile-nitro/android/app/src/main/java/com/t3tools/nitrotrial/MainActivity.kt",
      "package com.t3tools.nitrotrial",
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/T3UIKit/ios/CacheFilePreview.swift",
      '      .appendingPathComponent("t3code", isDirectory: true),',
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/com/margelo/nitro/app/t3platform/T3AgentNotifications.kt",
      'private const val STORE = "t3-agent-notifications"',
      "identifier",
    ],
    [
      ".github/scripts/asc-next-build-number.mjs",
      'const DEFAULT_BUNDLE_ID = "com.t3tools.nitrotrial";',
      "identifier",
    ],
    [
      ".github/workflows/mobile-nitro-cd.yml",
      "# (com.t3tools.nitrotrial) to TestFlight",
      "identifier",
    ],
    ["pnpm-lock.yaml", "      app-t3uikit:", "identifier"],
    ["pnpm-lock.yaml", "        specifier: link:Modules/T3UIKit", "identifier"],
    [
      "patches/nitro-ui-navigation@0.4.0.patch",
      '+      val resId = context.resources.getIdentifier("ic_t3_compose", "drawable", context.packageName)',
      "identifier",
    ],
    [
      "scripts/release-smoke.ts",
      '  "apps/mobile-nitro/Modules/T3UIKit/package.json",',
      "identifier",
    ],
    // What it shares with apps/mobile renames with it: the linked lexer sources, the symlinked
    // tunnel Swift, the mobile app's link schemes and the paths into apps/mobile.
    [
      "apps/mobile-nitro/Modules/T3Highlights/cpp/HybridT3Highlights.cpp",
      '#include "t3_highlights.h"',
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/T3Highlights/android/src/main/cpp/T3HighlightsJni.cpp",
      "  const int64_t count = t3_highlights_tokenize(",
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/T3UIKit/ios/HybridTunnelWebView.swift",
      "  private var listener: T3SocksListener?",
      "identifier",
    ],
    [
      "apps/mobile-nitro/Modules/T3UIKit/ios/HybridTunnelWebView.swift",
      "enum T3Loopback {",
      "identifier",
    ],
    [
      "apps/mobile-nitro/scripts/native-fingerprint.ts",
      '  "apps/mobile/modules/t3-highlights/cpp/t3_highlights.c",',
      "identifier",
    ],
    [
      ".github/workflows/mobile-nitro-cd.yml",
      "      - apps/mobile/modules/t3-highlights/**",
      "identifier",
    ],
    [
      "apps/mobile-nitro/src/features/settings/pairing.ts",
      '  if (url.protocol === "t3code:") {',
      "identifier",
    ],
    [
      "apps/mobile-nitro/src/navigation/appLinks.test.ts",
      '    expect(parseAppLink("t3code://threads/env-1/thread-2")).toEqual({',
      "identifier",
    ],
    // Theme ids are wire, and the terminal snapshot magic spells its bytes.
    ["apps/mobile-nitro/src/state/preferences.logic.ts", '  lightThemeId: "t3-code",', "kept"],
    [".github/workflows/mobile-showcase-screenshots.yml", "        default: t3-code", "kept"],
    [
      "apps/mobile-nitro/Modules/T3Terminal/android/src/main/cpp/T3TerminalJni.cpp",
      '// "T3VT" in little endian.',
      "kept",
    ],
    [
      "apps/mobile/modules/t3-terminal/android/src/main/cpp/t3_terminal_jni.cpp",
      '// "T3VT" in little endian.',
      "kept",
    ],
    // apps/mobile is its own app: Lathe bundle ids, schemes, modules, storage and native symbols.
    [
      "apps/mobile/app.config.ts",
      '    iosBundleIdentifier: "com.t3tools.t3code.dev",',
      "identifier",
    ],
    ["apps/mobile/app.config.ts", '    scheme: "t3code-preview",', "identifier"],
    ["apps/mobile/app.config.ts", '    scheme: "t3code",', "identifier"],
    ["apps/mobile/app.config.ts", '  slug: "t3-code",', "identifier"],
    [
      "apps/mobile/src/lib/appLinking.ts",
      "    !/^t3code(-dev|-preview)?:\\/*$/.test(url) &&",
      "identifier",
    ],
    [
      "apps/mobile/src/lib/appLinking.test.ts",
      '  it.each(["t3code://expo-sharing/anything"])("ignores lifecycle URL %s", (url) => {',
      "identifier",
    ],
    ["apps/mobile/app.config.test.ts", '  [undefined, "com.t3tools.t3code"],', "identifier"],
    [
      "apps/mobile/modules/t3-terminal/android/build.gradle",
      "  namespace 'expo.modules.t3terminal'",
      "identifier",
    ],
    [
      "apps/mobile/modules/t3-terminal/android/build.gradle",
      "group = 'com.t3tools.terminal'",
      "identifier",
    ],
    [
      "apps/mobile/modules/t3-composer-editor/android/build.gradle",
      "group = 'com.t3tools.composereditor'",
      "identifier",
    ],
    [
      "apps/mobile/modules/t3-highlights/cpp/HybridT3Highlights.cpp",
      "namespace margelo::nitro::t3highlights {",
      "identifier",
    ],
    [
      "apps/mobile/src/persistence/mobile-database.ts",
      'const DATABASE_NAME = "t3code-client.db";',
      "identifier",
    ],
    [
      "apps/mobile/src/features/threads/mcpAppRelayDocument.ts",
      "var stop=function(reason){dispose();send({t3:reason});};",
      "identifier",
    ],
    ["apps/mobile/.swiftlint.yml", "  - ios/T3Code", "identifier"],
    [
      "scripts/scenarios/mobile-usage-cost-follows-app-language.e2e.ts",
      '  await device.openLink("t3code-dev://settings/language", { app: "com.t3tools.t3code.dev" });',
      "identifier",
    ],
    ["scripts/e2e.config.ts", '        bundleId: "com.t3tools.t3code.dev",', "identifier"],
    ["pnpm-lock.yaml", "        specifier: file:./modules/t3-highlights", "identifier"],
    [
      "apps/mobile/package.json",
      '    "@lathe/mobile-terminal-native": "file:./modules/t3-terminal",',
      "identifier",
    ],
    [
      "apps/mobile-nitro/android/app/build.gradle.kts",
      '    sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")',
      "identifier",
    ],
    [
      "apps/mobile/modules/t3-terminal/ios/T3TerminalView.swift",
      '    accessibilityIdentifier = "t3-terminal-\\(terminalKey)"',
      "identifier",
    ],
    // A web scenario's IndexedDB name is not a mobile link scheme.
    [
      "scripts/scenarios/branch-picker-keeps-offline-refs.e2e.ts",
      '      const open = indexedDB.open("t3code:connection-runtime");',
      "kept",
    ],
    [
      ".github/workflows/mobile-eas-preview.yml",
      '  | "https://expo.dev/accounts/pingdotgg/projects/t3-code/builds/\\(.id)"',
      "upstream-reference",
    ],
    [
      "docs/operations/02_connect-setup.md",
      "1. Register each Android package (`com.t3tools.t3code.{dev,preview}` / `com.t3tools.t3code`) in Firebase.",
      "identifier",
    ],
    // Lathe Connect's protocol renames with the relay, which is Lathe's own...
    [
      "apps/mobile/modules/t3-agent-notifications/android/src/main/java/expo/modules/t3agentnotifications/AgentNotifications.kt",
      '    if (remoteMessage.data["t3_kind"] == "agent_activity") {',
      "identifier",
    ],
    [
      "apps/mobile/src/features/cloud/managedRelayTokenStore.ts",
      '  clientId: Schema.Literals(["t3-mobile", "t3-web"]),',
      "identifier",
    ],
    // ...but not what it exchanges with servers or upstream's services.
    [
      "apps/mobile/src/features/x.ts",
      "  // Copied thread links open this app only while app.t3.codes lists it.",
      "identifier",
    ],
    [
      "scripts/mobile-native-client.ts",
      '  const expected = response.headers["x-t3-digest"] ?? "";',
      "upstream-reference",
    ],
    [
      "scripts/mobile-native-client.ts",
      '      yield* fs.readFileString(path.join(home, ".config/t3-task-cache/credentials.json")),',
      "upstream-reference",
    ],
    [
      "apps/mobile/src/features/threads/SyncedConversation.tsx",
      "From T3 Code",
      "upstream-reference",
    ],
    // The desktop's upstream identity stays upstream's outside the mobile app.
    [
      "apps/web/public/.well-known/assetlinks.json",
      '      "package_name": "com.t3tools.t3code",',
      "upstream-reference",
    ],
    // wasm2c names the module's function types t0, t1, ...
    [
      "apps/mobile/modules/t3-highlights/Vendor/highlights/highlights.c",
      'FUNC_TYPE_T(w2c_highlights_t3) = "\\x89";',
      "false-positive",
    ],
    // New internal names in shared code.
    [
      "apps/server/src/speech/localSynthesisWorker.ts",
      '        type: "t3-synthesis-chunk",',
      "identifier",
    ],
    [
      "apps/server/src/speech/LocalSpeechSynthesis.ts",
      '    const completeMarker = path.join(runtimeDirectory, ".t3-complete");',
      "identifier",
    ],
    [
      "apps/server/src/device/SshDeviceHost.ts",
      'const FORWARDS_HELD = "t3-device-forwards-held";',
      "identifier",
    ],
    [
      "apps/server/src/peer/handoff/HandoffGit.ts",
      'export const MOVED_BRANCH_PREFIX = "t3code/moved/";',
      "identifier",
    ],
    [
      "apps/server/src/peer/handoff/HandoffGit.ts",
      'const SUBMODULE_PROBE_BRANCH = "t3-handoff-init";',
      "identifier",
    ],
    [
      "apps/server/src/vcs/GitVcsDriverCore.ts",
      "  const copyPath = `${indexPath}.t3-refresh-${process.pid}-${++indexRefreshCopies}`;",
      "identifier",
    ],
    [
      "apps/server/src/orchestration-v2/story/regressions/provider-event-ingestor.story.ts",
      '      const branch = renamed ? "t3/abcd1234" : "child-feature";',
      "identifier",
    ],
    [
      "apps/web/src/components/cloud/HostRequests.tsx",
      '    <section className="border-t py-4" aria-labelledby="t3-connect-host-requests">',
      "identifier",
    ],
    [
      "apps/web/src/components/files/RenderedMarkdownFind.tsx",
      '    CSS.highlights.set("t3-file-find-active", fileHighlights.active);',
      "identifier",
    ],
    [
      "apps/web/src/speech/readAloudHighlight.ts",
      'const WORD_HIGHLIGHT = "t3-read-aloud-word";',
      "identifier",
    ],
    [
      "apps/web/src/threadPopoutStore.ts",
      "  const name = `t3-thread-popout:${openedPopouts}`;",
      "identifier",
    ],
    [
      "packages/client-runtime/src/threadRowPreviewThreads.ts",
      '  "t3/mobile-workflows",',
      "display",
    ],
    [
      "packages/provider-core/src/server/mcpSession.ts",
      'export const MCP_DIRECT_TOOLS_HEADER = "t3-direct-tools";',
      "identifier",
    ],
    [
      "packages/shared/src/devProxy.ts",
      'export const DESKTOP_FRONTEND_WATCH_PATH = "/@t3code/desktop-frontend";',
      "identifier",
    ],
    [
      "packages/shared/src/devProxy.ts",
      '    JSON.stringify(["t3code-frontend-v1", challenge, instance, url, status, type, digest]),',
      "identifier",
    ],
    [
      "packages/shared/src/htmlRender.ts",
      'export const HTML_RENDER_FULLSCREEN_PARAM = "t3-fullscreen";',
      "identifier",
    ],
    [
      "packages/shared/src/mcpApp.ts",
      'var check=new Event("t3-mcp-app-document-check"),confirmed=false;',
      "identifier",
    ],
    [
      "packages/shared/src/otelEnvironment.ts",
      '  return { url, export: { ...t3.export, headers: undefined }, source: "settings" };',
      "identifier",
    ],
    ["apps/docs/Sidebar.astro", "<div data-t3-sidebar>", "identifier"],
    ["apps/docs/Sidebar.astro", 'const KEY = "t3-docs-nav-groups";', "identifier"],
    ["apps/docs/theme.css", ".t3-nav-more:hover {", "identifier"],
    // A shared export the kept mobile app imports renames with its package.
    [
      "apps/mobile/src/features/threads/McpSignInSheet.tsx",
      'import { isT3McpServer } from "@t3tools/shared/agentTools";',
      "identifier",
    ],
    // MCP sign-in owners live only in the server's memory, unlike provider credential owners.
    [
      "apps/server/src/mcpApps/McpSignIn.ts",
      '          owners.set(key, { owner: "t3" });',
      "identifier",
    ],
    ["apps/server/src/mcpApps/McpSignIn.ts", '      if (attempt?.owner === "t3") {', "identifier"],
    // Lint directives name the renamed plugin in every file, relay source and test fixtures too.
    [
      "infra/relay/src/http/Api.ts",
      "    // oxlint-disable-next-line t3code/require-error-cause -- auth failure",
      "identifier",
    ],
    [
      "apps/server/src/mcp/McpToolAccess.race.test.ts",
      "    // oxlint-disable-next-line t3code/require-error-cause -- test stub tool",
      "identifier",
    ],
    // The MCP app document handshake key, read back by a relay document.
    [
      "apps/mobile-nitro/src/features/thread/mcpAppRelayDocument.ts",
      "    if(!e.data||e.data.t3!==${scriptValue(MCP_APP_DOCUMENT_MESSAGE)}||e.data.proof!==proof){",
      "wire-peer",
    ],
    // An upstream link right after an escape sequence is still an upstream link.
    [
      "apps/mobile-nitro/src/features/sharing/incomingShareModel.test.ts",
      '      "Fix this bug:\\n\\nhttps://t3.codes",',
      "upstream-reference",
    ],
    // Lathe Connect host requests hash these domains, and the relay must compute the same code.
    [
      "packages/shared/src/hostRequest.ts",
      "  const digest = hash(`t3-host-request-code-v1:${input.requestId}:${input.hostKeyThumbprint}`);",
      "identifier",
    ],
    // How read-aloud speaks an upstream link it is given.
    [
      "packages/shared/src/readAloud.test.ts",
      '    "proj merge request 7, t3.codes/docs, example.com, labeled",',
      "upstream-reference",
    ],
    // Branches a handoff makes, also where a test builds one.
    [
      "apps/server/src/peer/handoff/ThreadHandoff.test.ts",
      "      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;",
      "identifier",
    ],
    // Lathe Connect and the Lathe account that signs in to it.
    [
      "packages/client-runtime/src/connection/diagnosis.ts",
      "  msg`did not accept this device's sign-in. Retry, or sign out of T3 Connect and sign in to T3 Code again.`,",
      "display",
    ],
    ["apps/server/src/cli/up.ts", '  "Allow access with your T3 account.",', "display"],
    // Releases of upstream's audio.cpp repository, which the server downloads from.
    [
      "packages/audio-cpp/src/runtime.ts",
      'export const AUDIO_CPP_VERSION = "t3-2026.11.30";',
      "wire-peer",
    ],
    [
      "apps/server/src/speech/LocalSpeechSynthesis.ts",
      'const VOICE_CLIP_RELEASE = "t3-2026.11.17";',
      "wire-peer",
    ],
    // Upstream's docs site; main points the picker at the fork's own guide instead.
    [
      "apps/desktop/src/window/DesktopFrontendPages.ts",
      'export const GUIDE = "https://t3.codes/docs/custom-frontends";',
      "upstream-reference",
    ],
  ])("classifies %s: %s as %s", (path, line, expected) => {
    expect(classOf(path, line)).toBe(expected);
  });

  it("keeps a repository name whose owner sits on the line before", () => {
    const text = '  owner: "pingdotgg",\n  repo: "t3code",\n';
    const hit = findRenameOccurrences("scripts/build-desktop-artifact.test.ts", text)[0];
    if (!hit) throw new Error("no hit");
    expect(classifyRenameOccurrence(FORK_RENAME_RULES, hit)?.class).toBe("upstream-reference");
  });

  it("leaves a name no rule knows unclassified, so the rename stops", () => {
    expect(classOf("apps/server/src/x.ts", 'const NEW_NAME = "t3wombat";')).toBe("unclassified");
  });

  it("gives every rule a distinct id", () => {
    const ids = FORK_RENAME_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
