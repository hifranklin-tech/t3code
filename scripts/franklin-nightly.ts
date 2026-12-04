#!/usr/bin/env node
/** Franklin fork nightly: newest upstream nightly + this fork's changes, published as a fork release. */

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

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

/** Newest `v<x.y.z>-nightly.<date>.<run>` by semver order, without the `v`. */
export function newestNightly(tags: ReadonlyArray<string>): Option.Option<string> {
  void tags;
  throw new Error("not implemented");
}

/** Every draft, and the published nightlies past the newest `keep`. */
export function releasesToPrune(
  releases: ReadonlyArray<ForkReleaseSummary>,
  keep: number,
): ReadonlyArray<string> {
  void releases;
  void keep;
  throw new Error("not implemented");
}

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
  void input;
  yield* ForkReleases;
  throw new Error("not implemented");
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
  void input;
  yield* ForkReleases;
  throw new Error("not implemented");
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
