#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - hashes release assets with node:crypto.
/** Franklin fork nightly: newest upstream nightly + this fork's changes, published as a fork release. */

import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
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

export class GitCommandError extends Schema.TaggedError<GitCommandError>()("GitCommandError", {
  operation: Schema.String,
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `git ${this.operation} failed${this.exitCode === undefined ? "" : ` with exit code ${this.exitCode}`}.`;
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

/** Every draft, and the published nightlies past the newest `keep`. */
export function releasesToPrune(
  releases: ReadonlyArray<ForkReleaseSummary>,
  keep: number,
): ReadonlyArray<string> {
  const drafts = releases.filter((release) => release.draft).map((release) => release.tag);
  const published = releases
    .filter((release) => !release.draft && nightlyVersionOf(release.tag) !== undefined)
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
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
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
    Effect.mapError((cause) => new GitCommandError({ operation: args[0] ?? "", cause })),
  );

const git = Effect.fn("franklin_nightly.git")(function* (
  repoDir: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* gitResult(repoDir, args);
  if (result.exitCode !== 0) {
    return yield* new GitCommandError({
      operation: args[0] ?? "",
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
    .pipe(Effect.mapError((cause) => new GitCommandError({ operation: "diff", cause })));
  const patchPath = path.join(tempDir, "fork.patch");
  yield* git(repoDir, ["diff", "--binary", "--full-index", `--output=${patchPath}`, base, forkSha]);
  yield* git(repoDir, ["checkout", "--quiet", "--detach", input.upstreamSha]);
  const patch = yield* fs
    .readFileString(patchPath)
    .pipe(Effect.mapError((cause) => new GitCommandError({ operation: "diff", cause })));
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
  | GitCommandError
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

/** build-cli-archive.ts packs the executable as `<archive stem>/t3`. */
const extractExecutable = Effect.fn("franklin_nightly.extractExecutable")(function* (
  archivePath: string,
  targetDir: string,
) {
  const path = yield* Path.Path;
  const extracted = yield* runProcess("tar", ["-xzf", archivePath, "-C", targetDir]).pipe(
    Effect.mapError((cause) => new GitCommandError({ operation: "tar", cause })),
  );
  if (extracted.exitCode !== 0) {
    return yield* new GitCommandError({
      operation: "tar",
      exitCode: extracted.exitCode,
      cause: extracted.stderr,
    });
  }
  return path.join(targetDir, path.basename(archivePath).replace(/\.tar\.gz$/, ""), "t3");
});

export const publish = Effect.fn("franklin_nightly.publish")(function* (input: {
  readonly version: string;
  readonly archivePath: string;
  readonly upstreamSha: string;
  readonly forkSha: string;
  readonly keep: number;
}): Effect.fn.Return<
  void,
  CliArchiveMissingError | GitCommandError | ForkReleasesError,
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
      const fail = (cause: unknown) => new GitCommandError({ operation: "checksum", cause });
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
  for (const tag of releasesToPrune(yield* releases.list, input.keep)) {
    yield* releases.remove(tag);
  }
});

const prepareCommand = Command.make("prepare", {
  upstream: Flag.String("upstream").pipe(
    Flag.withDefault("https://github.com/pingdotgg/t3code.git"),
  ),
  githubOutput: Flag.Boolean("github-output"),
});

const publishCommand = Command.make("publish", {
  version: Flag.String("version"),
  archive: Flag.String("archive"),
  upstreamSha: Flag.String("upstream-sha"),
  forkSha: Flag.String("fork-sha"),
  keep: Flag.Int("keep").pipe(Flag.withDefault(14)),
});

export const franklinNightlyCommand = Command.make("franklin-nightly").pipe(
  Command.withSubcommands([prepareCommand, publishCommand]),
);
