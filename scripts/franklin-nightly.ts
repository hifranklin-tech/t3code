#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- hashes release assets with node:crypto.
/** Franklin fork nightly: newest upstream nightly + this fork's changes, published as a fork release. */

import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { compareSemverVersions } from "@t3tools/shared/semver";

/** What `prepare` left in the checkout: nothing to build, or upstream N plus the fork's net diff. */
export type Prepared =
  | { readonly build: false; readonly version: string }
  | {
      readonly build: true;
      readonly version: string;
      readonly upstreamSha: string;
      readonly forkSha: string;
    };

/** A fork release's state for one version. Only "published" lets a night skip. */
export type ForkReleaseState = "published" | "draft" | "bare-tag" | "absent";

export interface ForkReleaseSummary {
  readonly tag: string;
  readonly draft: boolean;
}

export class NoUpstreamNightlyError extends Schema.TaggedError<NoUpstreamNightlyError>()(
  "NoUpstreamNightlyError",
  { upstreamUrl: Schema.String },
) {
  override get message(): string {
    return `No v*-nightly.* tag was found at ${this.upstreamUrl}.`;
  }
}

export class ForkTagWithoutReleaseError extends Schema.TaggedError<ForkTagWithoutReleaseError>()(
  "ForkTagWithoutReleaseError",
  { version: Schema.String, state: Schema.Literals(["draft", "bare-tag"]) },
) {
  override get message(): string {
    return `The fork has v${this.version} as a ${this.state} without a published release; remove it before the next run.`;
  }
}

export class ForkDiffConflictError extends Schema.TaggedError<ForkDiffConflictError>()(
  "ForkDiffConflictError",
  { version: Schema.String, forkSha: Schema.String, files: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `The fork's changes at ${this.forkSha} do not apply to v${this.version}: ${this.files.join(", ")}.`;
  }
}

export class CommandFailedError extends Schema.TaggedError<CommandFailedError>()(
  "CommandFailedError",
  {
    operation: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.operation} failed${this.exitCode === undefined ? "" : ` with exit code ${this.exitCode}`}.`;
  }
}

export class ForkReleasesError extends Schema.TaggedError<ForkReleasesError>()(
  "ForkReleasesError",
  {
    operation: Schema.String,
    tag: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Fork release ${this.operation}${this.tag === undefined ? "" : ` for ${this.tag}`} failed.`;
  }
}

export class CliArchiveMissingError extends Schema.TaggedError<CliArchiveMissingError>()(
  "CliArchiveMissingError",
  { archivePath: Schema.String },
) {
  override get message(): string {
    return `No CLI archive at ${this.archivePath}.`;
  }
}

/** The fork's GitHub releases. `create` publishes only after every asset is uploaded and listed. */
export class ForkReleases extends Context.Service<
  ForkReleases,
  {
    readonly state: (version: string) => Effect.Effect<ForkReleaseState, ForkReleasesError>;
    readonly create: (input: {
      readonly version: string;
      readonly targetSha: string;
      readonly title: string;
      readonly notes: string;
      readonly assets: ReadonlyArray<string>;
    }) => Effect.Effect<void, ForkReleasesError>;
    readonly list: Effect.Effect<ReadonlyArray<ForkReleaseSummary>, ForkReleasesError>;
    /** Deletes the release and its tag. */
    readonly remove: (tag: string) => Effect.Effect<void, ForkReleasesError>;
  }
>()("@t3tools/scripts/franklin-nightly/ForkReleases") {}

const NIGHTLY_VERSION = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;

const nightlyVersionOf = (tag: string): string | undefined => {
  const version = tag.startsWith("v") ? tag.slice(1) : undefined;
  return version !== undefined && NIGHTLY_VERSION.test(version) ? version : undefined;
};

/** Newest `v<x.y.z>-nightly.<date>.<run>` by semver order, without the `v`. */
export function newestNightly(tags: ReadonlyArray<string>): Option.Option<string> {
  const versions = tags.flatMap((tag) => nightlyVersionOf(tag) ?? []);
  return Option.fromUndefinedOr(versions.toSorted(compareSemverVersions).at(-1));
}

/** Every nightly draft, and the published nightlies past the newest `keep`. Other releases stay. */
export function releasesToPrune(
  releases: ReadonlyArray<ForkReleaseSummary>,
  keep: number,
): ReadonlyArray<string> {
  const nightlies = releases.filter((release) => nightlyVersionOf(release.tag) !== undefined);
  const drafts = nightlies.filter((release) => release.draft).map((release) => release.tag);
  const published = nightlies
    .filter((release) => !release.draft)
    .map((release) => release.tag)
    .toSorted((left, right) => compareSemverVersions(right.slice(1), left.slice(1)));
  return [...drafts, ...published.slice(keep)];
}

interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const runProcess = Effect.fn("franklin_nightly.runProcess")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
    readonly extendEnv?: boolean;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(command, args, options));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return { exitCode: Number(exitCode), stdout, stderr } satisfies ProcessResult;
}, Effect.scoped);

const gitResult = (repoDir: string, args: ReadonlyArray<string>) =>
  runProcess("git", args, { cwd: repoDir }).pipe(
    Effect.mapError(
      (cause) => new CommandFailedError({ operation: `git ${args[0] ?? ""}`, cause }),
    ),
  );

const git = Effect.fn("franklin_nightly.git")(function* (
  repoDir: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* gitResult(repoDir, args);
  if (result.exitCode !== 0) {
    return yield* new CommandFailedError({
      operation: `git ${args[0] ?? ""}`,
      exitCode: result.exitCode,
      cause: result.stderr,
    });
  }
  return result.stdout.trim();
});

const listUpstreamNightlyTags = Effect.fn("franklin_nightly.listUpstreamNightlyTags")(function* (
  repoDir: string,
  upstreamUrl: string,
) {
  const output = yield* git(repoDir, [
    "ls-remote",
    "--tags",
    "--refs",
    upstreamUrl,
    "v*-nightly.*",
  ]);
  return output
    .split("\n")
    .flatMap((line) => line.split("\t")[1]?.replace(/^refs\/tags\//, "") ?? []);
});

/** Upstream's tags live outside `refs/tags/`, where the fork's own `vN` already sits. */
const upstreamTagRef = (version: string) => `refs/upstream-tags/v${version}`;
const UPSTREAM_MAIN_REF = "refs/upstream/main";

const applyForkDiff = Effect.fn("franklin_nightly.applyForkDiff")(function* (input: {
  readonly repoDir: string;
  readonly version: string;
  readonly forkSha: string;
  readonly upstreamSha: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repoDir, forkSha } = input;
  const base = yield* git(repoDir, ["merge-base", UPSTREAM_MAIN_REF, forkSha]);
  const tempDir = yield* fs
    .makeTempDirectoryScoped()
    .pipe(Effect.mapError((cause) => new CommandFailedError({ operation: "fork patch", cause })));
  const patchPath = path.join(tempDir, "fork.patch");
  yield* git(repoDir, ["diff", "--binary", "--full-index", `--output=${patchPath}`, base, forkSha]);
  yield* git(repoDir, ["checkout", "--quiet", "--detach", input.upstreamSha]);
  const patch = yield* fs
    .readFileString(patchPath)
    .pipe(Effect.mapError((cause) => new CommandFailedError({ operation: "fork patch", cause })));
  if (patch.length === 0) return;
  const applied = yield* gitResult(repoDir, ["apply", "--3way", "--index", patchPath]);
  if (applied.exitCode === 0) return;
  const unmerged = yield* git(repoDir, ["diff", "--name-only", "--diff-filter=U"]);
  const rejected = [...applied.stderr.matchAll(/^error: (?:patch failed: )?([^:\n]+):/gm)].map(
    (match) => match[1] ?? "",
  );
  const files = unmerged.length > 0 ? unmerged.split("\n") : rejected;
  return yield* new ForkDiffConflictError({
    version: input.version,
    forkSha,
    files: [...new Set(files)],
  });
}, Effect.scoped);

export const prepare = Effect.fn("franklin_nightly.prepare")(function* (input: {
  readonly repoDir: string;
  readonly upstreamUrl: string;
}): Effect.fn.Return<
  Prepared,
  | NoUpstreamNightlyError
  | ForkTagWithoutReleaseError
  | ForkDiffConflictError
  | CommandFailedError
  | ForkReleasesError,
  ForkReleases | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const releases = yield* ForkReleases;
  const { repoDir, upstreamUrl } = input;
  const newest = newestNightly(yield* listUpstreamNightlyTags(repoDir, upstreamUrl));
  if (Option.isNone(newest)) {
    return yield* new NoUpstreamNightlyError({ upstreamUrl });
  }
  const version = newest.value;
  const state = yield* releases.state(version);
  if (state === "published") return { build: false, version };
  if (state !== "absent") {
    return yield* new ForkTagWithoutReleaseError({ version, state });
  }

  const forkSha = yield* git(repoDir, ["rev-parse", "HEAD"]);
  yield* git(repoDir, [
    "fetch",
    "--quiet",
    "--no-tags",
    upstreamUrl,
    `+refs/heads/main:${UPSTREAM_MAIN_REF}`,
    `+refs/tags/v${version}:${upstreamTagRef(version)}`,
  ]);
  const upstreamSha = yield* git(repoDir, ["rev-parse", `${upstreamTagRef(version)}^{commit}`]);
  yield* applyForkDiff({ repoDir, version, forkSha, upstreamSha });
  return { build: true, version, upstreamSha, forkSha };
});

const sha256File = Effect.fn("franklin_nightly.sha256File")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  yield* fs
    .stream(filePath)
    .pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
  return hash.digest("hex");
});

/** Removes what `releasesToPrune` selects. Also runs on skipped nights, so a failed prune is retried. */
export const prune = Effect.fn("franklin_nightly.prune")(function* (
  keep: number,
): Effect.fn.Return<void, ForkReleasesError, ForkReleases> {
  const releases = yield* ForkReleases;
  for (const tag of releasesToPrune(yield* releases.list, keep)) {
    yield* releases.remove(tag);
  }
});

/** build-cli-archive.ts packs the executable as `<one top-level directory>/t3`. */
const extractExecutable = Effect.fn("franklin_nightly.extractExecutable")(function* (
  archivePath: string,
  targetDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extracted = yield* runProcess("tar", ["-xzf", archivePath, "-C", targetDir]).pipe(
    Effect.mapError((cause) => new CommandFailedError({ operation: "tar", cause })),
  );
  if (extracted.exitCode !== 0) {
    return yield* new CommandFailedError({
      operation: "tar",
      exitCode: extracted.exitCode,
      cause: extracted.stderr,
    });
  }
  const [root] = yield* fs
    .readDirectory(targetDir)
    .pipe(Effect.mapError((cause) => new CommandFailedError({ operation: "tar", cause })));
  if (root === undefined) {
    return yield* new CommandFailedError({ operation: "tar", cause: "the archive was empty" });
  }
  return path.join(targetDir, root, "t3");
});

export const publish = Effect.fn("franklin_nightly.publish")(function* (input: {
  readonly version: string;
  readonly archivePath: string;
  readonly upstreamSha: string;
  readonly forkSha: string;
  readonly keep: number;
}): Effect.fn.Return<
  void,
  CliArchiveMissingError | CommandFailedError | ForkReleasesError,
  ForkReleases | ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const releases = yield* ForkReleases;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { version, archivePath } = input;
  if (!(yield* fs.exists(archivePath).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new CliArchiveMissingError({ archivePath });
  }
  yield* Effect.scoped(
    Effect.gen(function* () {
      const fail = (cause: unknown) => new CommandFailedError({ operation: "checksum", cause });
      const workDir = yield* fs.makeTempDirectoryScoped().pipe(Effect.mapError(fail));
      const extractDir = path.join(workDir, "extract");
      yield* fs.makeDirectory(extractDir).pipe(Effect.mapError(fail));
      const executable = yield* extractExecutable(archivePath, extractDir);
      const executableSha = yield* sha256File(executable).pipe(Effect.mapError(fail));
      const archiveSha = yield* sha256File(archivePath).pipe(Effect.mapError(fail));
      const sumsPath = path.join(workDir, "SHA256SUMS");
      const executableSumPath = path.join(workDir, "t3.sha256");
      yield* fs
        .writeFileString(sumsPath, `${archiveSha}  ${path.basename(archivePath)}\n`)
        .pipe(Effect.mapError(fail));
      yield* fs
        .writeFileString(executableSumPath, `${executableSha}  t3\n`)
        .pipe(Effect.mapError(fail));
      yield* releases.create({
        version,
        targetSha: input.forkSha,
        title: `v${version}`,
        notes: `Upstream nightly v${version} (${input.upstreamSha}) with the Franklin fork's changes from main ${input.forkSha}.`,
        assets: [archivePath, sumsPath, executableSumPath],
      });
    }),
  );
  yield* prune(input.keep);
});

const ReleaseView = Schema.fromJsonString(Schema.Struct({ isDraft: Schema.Boolean }));
const ReleaseAssets = Schema.fromJsonString(
  Schema.Struct({ assets: Schema.Array(Schema.Struct({ name: Schema.String })) }),
);
const ReleaseList = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ tagName: Schema.String, isDraft: Schema.Boolean })),
);

/** `gh` resolves the repository from GH_REPO, else from the checkout's remote. */
export const ForkReleasesLive = Layer.effect(
  ForkReleases,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const repository = yield* Config.option(Config.NonEmptyString("GITHUB_REPOSITORY"));
    const env = Option.match(repository, {
      onNone: () => ({}),
      onSome: (repo): Record<string, string> => ({ GH_REPO: repo }),
    });
    const ghResult = (operation: string, tag: string | undefined, args: ReadonlyArray<string>) =>
      runProcess("gh", args, { env, extendEnv: true }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) => new ForkReleasesError({ operation, tag, cause })),
      );
    const gh = Effect.fn("franklin_nightly.gh")(function* (
      operation: string,
      tag: string | undefined,
      args: ReadonlyArray<string>,
    ) {
      const result = yield* ghResult(operation, tag, args);
      if (result.exitCode !== 0) {
        return yield* new ForkReleasesError({ operation, tag, cause: result.stderr });
      }
      return result.stdout;
    });
    const decode =
      <A>(schema: Schema.Codec<A, string>, operation: string, tag?: string) =>
      (text: string) =>
        Schema.decodeEffect(schema)(text).pipe(
          Effect.mapError((cause) => new ForkReleasesError({ operation, tag, cause })),
        );

    return ForkReleases.of({
      state: Effect.fn("franklin_nightly.ForkReleases.state")(function* (version) {
        const tag = `v${version}`;
        const view = yield* ghResult("state", tag, ["release", "view", tag, "--json", "isDraft"]);
        if (view.exitCode === 0) {
          const { isDraft } = yield* decode(ReleaseView, "state", tag)(view.stdout);
          return isDraft ? "draft" : "published";
        }
        if (!/release not found/i.test(view.stderr)) {
          return yield* new ForkReleasesError({ operation: "state", tag, cause: view.stderr });
        }
        const ref = yield* ghResult("state", tag, [
          "api",
          `repos/{owner}/{repo}/git/ref/tags/${tag}`,
          "--silent",
        ]);
        if (ref.exitCode === 0) return "bare-tag";
        if (/HTTP 404/.test(ref.stderr)) return "absent";
        return yield* new ForkReleasesError({ operation: "state", tag, cause: ref.stderr });
      }),
      create: Effect.fn("franklin_nightly.ForkReleases.create")(function* (release) {
        const tag = `v${release.version}`;
        yield* gh("create", tag, [
          "release",
          "create",
          tag,
          "--draft",
          "--target",
          release.targetSha,
          "--title",
          release.title,
          "--notes",
          release.notes,
        ]);
        yield* gh("upload", tag, ["release", "upload", tag, ...release.assets]);
        const { assets } = yield* gh("verify", tag, [
          "release",
          "view",
          tag,
          "--json",
          "assets",
        ]).pipe(Effect.flatMap(decode(ReleaseAssets, "verify", tag)));
        const uploaded = new Set(assets.map((asset) => asset.name));
        const missing = release.assets
          .map((asset) => asset.split(/[\\/]/).at(-1) ?? asset)
          .filter((name) => !uploaded.has(name));
        if (missing.length > 0) {
          return yield* new ForkReleasesError({ operation: "verify", tag, cause: missing });
        }
        yield* gh("publish", tag, ["release", "edit", tag, "--draft=false", "--latest"]);
      }),
      list: gh("list", undefined, [
        "release",
        "list",
        "--json",
        "tagName,isDraft",
        "--limit",
        "1000",
      ]).pipe(
        Effect.flatMap(decode(ReleaseList, "list")),
        Effect.map((releases) =>
          releases.map((release) => ({ tag: release.tagName, draft: release.isDraft })),
        ),
      ),
      // A draft has no git tag yet, and `--cleanup-tag` fails when the tag is missing.
      remove: Effect.fn("franklin_nightly.ForkReleases.remove")(function* (tag) {
        const { isDraft } = yield* gh("remove", tag, [
          "release",
          "view",
          tag,
          "--json",
          "isDraft",
        ]).pipe(Effect.flatMap(decode(ReleaseView, "remove", tag)));
        yield* gh("remove", tag, [
          "release",
          "delete",
          tag,
          "--yes",
          ...(isDraft ? [] : ["--cleanup-tag"]),
        ]);
      }),
    });
  }),
);

const writePreparedOutput = Effect.fn("franklin_nightly.writePreparedOutput")(function* (
  prepared: Prepared,
  githubOutput: boolean,
) {
  const entries = [
    ["build", String(prepared.build)],
    ["version", prepared.version],
    ...(prepared.build
      ? [
          ["upstream_sha", prepared.upstreamSha],
          ["fork_sha", prepared.forkSha],
        ]
      : []),
  ];
  const serialized = entries.map(([key, value]) => `${key}=${value}\n`).join("");
  if (!githubOutput) {
    yield* Console.log(serialized.trimEnd());
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const outputPath = yield* Config.NonEmptyString("GITHUB_OUTPUT");
  yield* fs.writeFileString(outputPath, serialized, { flag: "a" });
});

const prepareCommand = Command.make(
  "prepare",
  {
    upstream: Flag.String("upstream").pipe(
      Flag.withDescription("Upstream repository whose newest nightly tag is built."),
      Flag.withDefault("https://github.com/pingdotgg/t3code.git"),
    ),
    githubOutput: Flag.Boolean("github-output").pipe(
      Flag.withDescription("Write build, version, upstream_sha, and fork_sha to GITHUB_OUTPUT."),
      Flag.withDefault(false),
    ),
  },
  ({ upstream, githubOutput }) =>
    prepare({ repoDir: process.cwd(), upstreamUrl: upstream }).pipe(
      Effect.flatMap((prepared) => writePreparedOutput(prepared, githubOutput)),
    ),
).pipe(
  Command.withDescription("Leave upstream's newest nightly plus the fork's diff checked out."),
);

const keepFlag = Flag.Int("keep").pipe(
  Flag.withDescription("Published fork nightlies to keep."),
  Flag.withDefault(14),
);

const publishCommand = Command.make(
  "publish",
  {
    version: Flag.String("version").pipe(
      Flag.withDescription("Version to release, without the v."),
    ),
    archive: Flag.String("archive").pipe(Flag.withDescription("The linux-x64 CLI archive.")),
    upstreamSha: Flag.String("upstream-sha").pipe(
      Flag.withDescription("Upstream nightly commit the build started from."),
    ),
    forkSha: Flag.String("fork-sha").pipe(
      Flag.withDescription("Fork main commit whose diff was applied; the release tag points here."),
    ),
    keep: keepFlag,
  },
  ({ version, archive, upstreamSha, forkSha, keep }) =>
    publish({ version, archivePath: archive, upstreamSha, forkSha, keep }),
).pipe(Command.withDescription("Publish the CLI archive as the fork release and prune old ones."));

const pruneCommand = Command.make("prune", { keep: keepFlag }, ({ keep }) => prune(keep)).pipe(
  Command.withDescription("Remove nightly drafts and the published nightlies past keep."),
);

export const franklinNightlyCommand = Command.make("franklin-nightly").pipe(
  Command.withSubcommands([prepareCommand, publishCommand, pruneCommand]),
);

if (import.meta.main) {
  Command.run(franklinNightlyCommand, { version: "0.0.0" }).pipe(
    Effect.provide(ForkReleasesLive.pipe(Layer.provideMerge(NodeServices.layer))),
    NodeRuntime.runMain,
  );
}
