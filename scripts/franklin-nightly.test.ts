// oxlint-disable effecttsgo/node-builtin-import -- Builds fixture Git repositories and archives in temporary directories.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import {
  ForkDiffConflictError,
  ForkReleases,
  ForkReleasesLive,
  type ForkReleaseState,
  type ForkReleaseSummary,
  ForkTagWithoutReleaseError,
  newestNightly,
  prepare,
  prune,
  publish,
  releasesToPrune,
} from "./franklin-nightly.ts";

const N = "0.1.2-nightly.20261204.7";

function makeDir(prefix: string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  return {
    dir,
    write: (relativePath: string, contents: string) => {
      const filePath = NodePath.join(dir, relativePath);
      NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
      NodeFS.writeFileSync(filePath, contents);
    },
    read: (relativePath: string) => NodeFS.readFileSync(NodePath.join(dir, relativePath), "utf8"),
    exists: (relativePath: string) => NodeFS.existsSync(NodePath.join(dir, relativePath)),
    git: (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "tag.gpgsign=false",
          "-c",
          "init.defaultBranch=main",
          ...args,
        ],
        { cwd: dir, stdio: "pipe", encoding: "utf8" },
      ).trim(),
    [Symbol.dispose]: () => NodeFS.rmSync(dir, { recursive: true, force: true }),
  };
}

function commitAll(repo: ReturnType<typeof makeDir>, message: string) {
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

/** Upstream: base → (fork branches here) → upstream edits shared.txt → tagged N adds d.txt. */
function makeUpstream() {
  const upstream = makeDir("franklin-nightly-upstream-");
  upstream.git("init", "--quiet");
  upstream.write("shared.txt", "base\nkeep\n");
  upstream.write("bin.dat", "\u0000\u0001binary");
  const base = commitAll(upstream, "base");
  upstream.git("tag", "v0.1.1-nightly.20261201.3");
  upstream.write("shared.txt", "upstream\nkeep\n");
  upstream.write("c.txt", "c\n");
  const upstreamEdit = commitAll(upstream, "upstream edit");
  upstream.write("d.txt", "d\n");
  const tagged = commitAll(upstream, "nightly");
  upstream.git("tag", "-a", `v${N}`, "-m", "nightly");
  upstream.git("tag", "v0.1.2-nightly.20261203.9");
  return { upstream, base, upstreamEdit, tagged };
}

function makeFork(upstreamDir: string, at: string) {
  const fork = makeDir("franklin-nightly-fork-");
  fork.git("init", "--quiet");
  fork.git("fetch", "--quiet", "--no-tags", upstreamDir, "main");
  fork.git("checkout", "--quiet", "-b", "main", at);
  return fork;
}

interface FakeCalls {
  readonly created: Array<{
    readonly version: string;
    readonly targetSha: string;
    readonly title: string;
    readonly notes: string;
    readonly assets: ReadonlyArray<{ readonly name: string; readonly contents: Buffer }>;
  }>;
  readonly removed: Array<string>;
}

function fakeReleases(input: {
  readonly state?: ForkReleaseState;
  readonly releases?: ReadonlyArray<ForkReleaseSummary>;
}) {
  const calls: FakeCalls = { created: [], removed: [] };
  const layer = Layer.succeed(ForkReleases, {
    state: () => Effect.succeed(input.state ?? "absent"),
    create: (release) =>
      Effect.sync(() => {
        calls.created.push({
          ...release,
          assets: release.assets.map((asset) => ({
            name: NodePath.basename(asset),
            contents: NodeFS.readFileSync(asset),
          })),
        });
      }),
    list: Effect.sync(() => input.releases ?? []),
    remove: (tag) =>
      Effect.sync(() => {
        calls.removed.push(tag);
      }),
  });
  return { calls, layer: Layer.merge(layer, NodeServices.layer) };
}

describe("newestNightly", () => {
  it("picks the newest nightly across patch, date, and run", () => {
    assert.deepStrictEqual(
      newestNightly([
        "v0.1.9",
        "v0.1.2-nightly.20261204.7",
        "v0.1.2-nightly.20261204.10",
        "v0.1.2-nightly.20261130.99",
        "v0.1.1-nightly.20261231.1",
        "v0.1.3-preview.20261205.1",
        "nightly-v0.1.5-nightly.20261205.1",
      ]),
      Option.some("0.1.2-nightly.20261204.10"),
    );
    assert.deepStrictEqual(
      newestNightly(["v0.2.0-nightly.20261101.1", "v0.1.9-nightly.20261201.1"]),
      Option.some("0.2.0-nightly.20261101.1"),
    );
    assert.deepStrictEqual(newestNightly(["v0.1.9", "v0.1.3-preview.20261205.1"]), Option.none());
  });
});

describe("releasesToPrune", () => {
  it("drops nightly drafts and the published nightlies past the newest keep, nothing else", () => {
    const releases: ReadonlyArray<ForkReleaseSummary> = [
      { tag: "v0.1.2-nightly.20261203.1", draft: false },
      { tag: "v1.0.0", draft: true },
      { tag: "preview-123", draft: true },
      { tag: "v0.1.2-nightly.20261204.10", draft: false },
      { tag: "v0.1.2-nightly.20261204.9", draft: false },
      { tag: "v0.1.2-nightly.20261205.1", draft: true },
      { tag: "v0.1.1", draft: false },
      { tag: "v0.1.1-nightly.20261230.1", draft: false },
    ];
    assert.deepStrictEqual([...releasesToPrune(releases, 2)].toSorted(), [
      "v0.1.1-nightly.20261230.1",
      "v0.1.2-nightly.20261203.1",
      "v0.1.2-nightly.20261205.1",
    ]);
    assert.deepStrictEqual(releasesToPrune(releases, 14), ["v0.1.2-nightly.20261205.1"]);
  });
});

describe("prepare", () => {
  it.effect("skips a version the fork already published and leaves the checkout alone", () => {
    const { upstream, base } = makeUpstream();
    const fork = makeFork(upstream.dir, base);
    const { layer } = fakeReleases({ state: "published" });
    return Effect.gen(function* () {
      const head = fork.git("rev-parse", "HEAD");
      const prepared = yield* prepare({ repoDir: fork.dir, upstreamUrl: upstream.dir });
      assert.deepStrictEqual(prepared, { build: false, version: N });
      assert.equal(fork.git("rev-parse", "HEAD"), head);
      assert.equal(fork.git("for-each-ref", "refs/upstream-tags"), "");
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(Effect.sync(() => [upstream, fork].forEach((r) => r[Symbol.dispose]()))),
    );
  });

  it.effect.each(["draft", "bare-tag"] as const)(
    "fails on a fork %s without a published release",
    (state) => {
      const { upstream, base } = makeUpstream();
      const fork = makeFork(upstream.dir, base);
      const { layer } = fakeReleases({ state });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(prepare({ repoDir: fork.dir, upstreamUrl: upstream.dir }));
        assert.instanceOf(error, ForkTagWithoutReleaseError);
        assert.deepStrictEqual(
          { version: error.version, state: error.state },
          { version: N, state },
        );
      }).pipe(
        Effect.provide(layer),
        Effect.ensuring(Effect.sync(() => [upstream, fork].forEach((r) => r[Symbol.dispose]()))),
      );
    },
  );

  it.effect("leaves upstream N plus the fork's net diff, merge resolutions included", () => {
    const { upstream, base, upstreamEdit, tagged } = makeUpstream();
    const fork = makeFork(upstream.dir, base);
    fork.write("shared.txt", "fork\nkeep\n");
    fork.write("fork.txt", "fork only\n");
    fork.write("bin.dat", "\u0000\u0002fork binary");
    commitAll(fork, "fork change");
    fork.git("fetch", "--quiet", "--no-tags", upstream.dir, upstreamEdit);
    try {
      fork.git("merge", "--quiet", "--no-edit", upstreamEdit);
    } catch {
      fork.write("shared.txt", "fork+upstream\nkeep\n");
      fork.git("add", "shared.txt");
      fork.git("commit", "--quiet", "--no-edit");
    }
    // The fork's own vN tag must survive next to upstream's vN.
    fork.git("tag", `v${N}`);
    const forkSha = fork.git("rev-parse", "HEAD");
    const { calls, layer } = fakeReleases({ state: "absent" });
    return Effect.gen(function* () {
      const prepared = yield* prepare({ repoDir: fork.dir, upstreamUrl: upstream.dir });
      assert.deepStrictEqual(prepared, { build: true, version: N, upstreamSha: tagged, forkSha });
      assert.equal(fork.git("rev-parse", "HEAD"), tagged);
      assert.equal(
        fork.git("diff", "--cached", "--name-status", tagged),
        "M\tbin.dat\nA\tfork.txt\nM\tshared.txt",
      );
      assert.equal(fork.read("shared.txt"), "fork+upstream\nkeep\n");
      assert.equal(fork.read("fork.txt"), "fork only\n");
      assert.equal(fork.read("bin.dat"), "\u0000\u0002fork binary");
      assert.equal(fork.read("d.txt"), "d\n");
      assert.equal(
        fork.git("status", "--porcelain", "--untracked-files=no"),
        ["M  bin.dat", "A  fork.txt", "M  shared.txt"].join("\n"),
      );
      assert.equal(fork.git("rev-parse", `refs/tags/v${N}`), forkSha);
      assert.equal(fork.git("rev-parse", `refs/upstream-tags/v${N}^{commit}`), tagged);
      assert.equal(fork.git("for-each-ref", "--format=%(refname)", "refs/tags"), `refs/tags/v${N}`);
      assert.equal(
        fork.git("for-each-ref", "--format=%(refname)", "refs/upstream-tags"),
        `refs/upstream-tags/v${N}`,
      );
      assert.equal(calls.created.length, 0);
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(Effect.sync(() => [upstream, fork].forEach((r) => r[Symbol.dispose]()))),
    );
  });

  it.effect("reports the files a conflicting fork diff touches", () => {
    const { upstream, base } = makeUpstream();
    const fork = makeFork(upstream.dir, base);
    fork.write("shared.txt", "fork\nkeep\n");
    fork.write("fork.txt", "fork only\n");
    const forkSha = commitAll(fork, "fork change");
    const { calls, layer } = fakeReleases({ state: "absent" });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(prepare({ repoDir: fork.dir, upstreamUrl: upstream.dir }));
      assert.instanceOf(error, ForkDiffConflictError);
      assert.deepStrictEqual(
        { version: error.version, forkSha: error.forkSha, files: error.files },
        { version: N, forkSha, files: ["shared.txt"] },
      );
      assert.equal(calls.created.length, 0);
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(Effect.sync(() => [upstream, fork].forEach((r) => r[Symbol.dispose]()))),
    );
  });
});

describe("publish", () => {
  it.effect("uploads the archive with its checksums, then prunes to keep", () => {
    const work = makeDir("franklin-nightly-publish-");
    work.write(`t3-${N}-linux-x64/t3`, "#!/bin/sh\necho t3\n");
    work.write(`t3-${N}-linux-x64/lib/libfoo.so`, "lib");
    const archiveName = `t3-${N}-linux-x64.tar.gz`;
    NodeChildProcess.execFileSync("tar", ["-czf", archiveName, `t3-${N}-linux-x64`], {
      cwd: work.dir,
    });
    const archivePath = NodePath.join(work.dir, archiveName);
    const sha256 = (bytes: Buffer | string) =>
      NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    const { calls, layer } = fakeReleases({
      releases: [
        { tag: `v${N}`, draft: false },
        { tag: "v0.1.2-nightly.20261203.1", draft: false },
        { tag: "v0.1.1-nightly.20261202.1", draft: false },
        { tag: "v0.1.2-nightly.20261204.8", draft: true },
      ],
    });
    return Effect.gen(function* () {
      yield* publish({
        version: N,
        archivePath,
        upstreamSha: "a".repeat(40),
        forkSha: "b".repeat(40),
        keep: 2,
      });
      assert.equal(calls.created.length, 1);
      const [created] = calls.created;
      assert.deepStrictEqual(
        { version: created?.version, targetSha: created?.targetSha, title: created?.title },
        { version: N, targetSha: "b".repeat(40), title: `v${N}` },
      );
      assert.include(created?.notes, "a".repeat(40));
      assert.include(created?.notes, "b".repeat(40));
      const assets = new Map(created?.assets.map((asset) => [asset.name, asset.contents]));
      assert.deepStrictEqual([...assets.keys()], [archiveName, "SHA256SUMS", "t3.sha256"]);
      assert.equal(
        assets.get("SHA256SUMS")?.toString(),
        `${sha256(NodeFS.readFileSync(archivePath))}  ${archiveName}\n`,
      );
      assert.equal(assets.get("t3.sha256")?.toString(), `${sha256("#!/bin/sh\necho t3\n")}  t3\n`);
      assert.deepStrictEqual(calls.removed.toSorted(), [
        "v0.1.1-nightly.20261202.1",
        "v0.1.2-nightly.20261204.8",
      ]);
    }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => work[Symbol.dispose]())));
  });

  it.effect("fails before creating anything when the archive is missing", () => {
    const { calls, layer } = fakeReleases({});
    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        publish({
          version: N,
          archivePath: "/nonexistent/t3.tar.gz",
          upstreamSha: "a",
          forkSha: "b",
          keep: 2,
        }),
      );
      assert.equal(error._tag, "CliArchiveMissingError");
      assert.equal(calls.created.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("prune", () => {
  it.effect("removes what releasesToPrune selects without publishing anything", () => {
    const { calls, layer } = fakeReleases({
      releases: [
        { tag: `v${N}`, draft: false },
        { tag: "v0.1.2-nightly.20261203.1", draft: false },
        { tag: "v0.1.1-nightly.20261202.1", draft: false },
      ],
    });
    return Effect.gen(function* () {
      yield* prune(2);
      assert.deepStrictEqual(calls.removed, ["v0.1.1-nightly.20261202.1"]);
      assert.equal(calls.created.length, 0);
    }).pipe(Effect.provide(layer));
  });
});

describe("ForkReleasesLive", () => {
  it.effect("removes a draft without --cleanup-tag, since drafts have no tag yet", () => {
    const stub = makeDir("franklin-nightly-gh-");
    const draft = "v0.1.1-nightly.20261202.1";
    stub.write(
      "gh",
      [
        "#!/bin/sh",
        'echo "$*" >> "$(dirname "$0")/calls"',
        'if [ "$1 $2" = "release view" ]; then',
        `  if [ "$3" = "${draft}" ]; then echo '{"isDraft":true}'; else echo '{"isDraft":false}'; fi`,
        "  exit 0",
        "fi",
        `case "$*" in "release delete ${draft} "*--cleanup-tag*) echo "HTTP 422" >&2; exit 1;; esac`,
        "",
      ].join("\n"),
    );
    NodeFS.chmodSync(NodePath.join(stub.dir, "gh"), 0o755);
    vi.stubEnv("PATH", `${stub.dir}${NodePath.delimiter}${process.env.PATH ?? ""}`);
    return Effect.gen(function* () {
      const releases = yield* ForkReleases;
      yield* releases.remove(draft);
      yield* releases.remove(`v${N}`);
      const deletes = stub
        .read("calls")
        .split("\n")
        .filter((call) => call.startsWith("release delete"));
      assert.deepStrictEqual(deletes, [
        `release delete ${draft} --yes`,
        `release delete v${N} --yes --cleanup-tag`,
      ]);
    }).pipe(
      Effect.provide(ForkReleasesLive.pipe(Layer.provideMerge(NodeServices.layer))),
      Effect.ensuring(
        Effect.sync(() => {
          vi.unstubAllEnvs();
          stub[Symbol.dispose]();
        }),
      ),
    );
  });
});
