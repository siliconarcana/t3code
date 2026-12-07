import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as TriageService from "../triage/TriageService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubAccountSelector from "./GitHubAccountSelector.ts";

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** Records the checkouts the driver asks a pin for, and pins every one to the personal account. */
const makeSelector = () => {
  const pinnedFor: Array<string> = [];
  const layer = Layer.succeed(
    GitHubAccountSelector.GitHubAccountSelector,
    GitHubAccountSelector.GitHubAccountSelector.of({
      forCheckout: () => Effect.succeed({ host: "github.com", login: "personal" }),
      pinFor: (input) =>
        Effect.sync(() => {
          pinnedFor.push(input.cwd);
          return {
            host: "github.com",
            token: Redacted.make("personal-token"),
            credentialFingerprint: "github.com:personal",
          };
        }),
      forRepository: () => Effect.succeed(null),
      invalidate: () => Effect.void,
    }),
  );
  return { pinnedFor, layer };
};

const layerGitWorkflow = GitWorkflowService.layer.pipe(
  Layer.provide(
    Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
    }),
  ),
  Layer.provide(Layer.mock(GitManager.GitManager)({})),
  Layer.provideMerge(GitVcsDriver.layer),
);

/** A checkout whose `origin` is a local bare repository with a `main` branch. */
const makeCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "lathe-git-credentials-" });
  const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "lathe-git-remote-" });
  const run = (dir: string, args: ReadonlyArray<string>) =>
    driver.execute({ operation: "test.setupRepo", cwd: dir, args });
  yield* run(remote, ["init", "--bare", "-b", "main"]);
  yield* run(cwd, ["init", "-b", "main"]);
  yield* run(cwd, [
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  yield* run(cwd, ["remote", "add", "origin", remote]);
  yield* run(cwd, ["push", "origin", "main"]);
  return cwd;
});

/** Each build site of the driver records the instance it received. */
const makeBuildSites = () => {
  const received: Array<GitVcsDriver.GitVcsDriver["Service"]> = [];
  const site = () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        received.push(yield* GitVcsDriver.GitVcsDriver);
      }),
    ).pipe(Layer.provide(GitVcsDriver.layer));
  return { received, site };
};
type BuildSite = ReturnType<ReturnType<typeof makeBuildSites>["site"]>;

/**
 * The server's build order (server.ts `layerRuntimeDependencies`): the credential goes in context
 * first, then TriageService's bare build of the driver, then the runtime core where
 * GitWorkflowService builds it again. `extraSites` are further bare build sites, in that order.
 */
const serverSlice = (
  selector: Layer.Layer<GitHubAccountSelector.GitHubAccountSelector>,
  extraSites?: { readonly beforeCore: BuildSite; readonly inCore: BuildSite },
) =>
  Layer.merge(layerGitWorkflow, extraSites?.inCore ?? Layer.empty).pipe(
    Layer.provideMerge(TriageService.layer.pipe(Layer.provide(GitVcsDriver.layer))),
    Layer.provideMerge(extraSites?.beforeCore ?? Layer.empty),
    Layer.provideMerge(GitHubAccountSelector.layerGitRemoteCredentials),
    Layer.provideMerge(selector),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "lathe-git-credentials-" }).pipe(
        Layer.provide(platform),
      ),
    ),
    Layer.provideMerge(platform),
  );

const fetchBase = (cwd: string) =>
  Effect.gen(function* () {
    const workflow = yield* GitWorkflowService.GitWorkflowService;
    return yield* workflow.fetchWorktreeBaseCommit({
      cwd,
      refName: "main",
      remote: { remoteName: "origin", branchName: "main" },
    });
  });

it.effect("fetches a worktree base with the selected account's credential", () => {
  const selector = makeSelector();
  return Effect.gen(function* () {
    const cwd = yield* makeCheckout;
    const fetched = yield* fetchBase(cwd);
    assert.strictEqual(fetched?.remoteRefName, "origin/main");
    assert.include(selector.pinnedFor, cwd);
  }).pipe(Effect.scoped, Effect.provide(serverSlice(selector.layer)));
});

it.effect("gives every bare build site of the driver the one credentialed instance", () => {
  const selector = makeSelector();
  const sites = makeBuildSites();
  return Effect.gen(function* () {
    const cwd = yield* makeCheckout;
    yield* fetchBase(cwd);
    assert.include(selector.pinnedFor, cwd);
    const driver = yield* GitVcsDriver.GitVcsDriver;
    assert.lengthOf(sites.received, 2);
    for (const received of sites.received) assert.strictEqual(received, driver);
  }).pipe(
    Effect.scoped,
    Effect.provide(serverSlice(selector.layer, { beforeCore: sites.site(), inCore: sites.site() })),
  );
});
