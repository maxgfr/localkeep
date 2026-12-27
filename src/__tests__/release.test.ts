import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What the release must survive: the workflows and the scripts as they are, on a `gh` whose releases are files. */

const ROOT = join(import.meta.dir, "../..");
const ASSETS = [
  "localkeep-courier.js",
  "localkeep-pqbox.min.js",
  "localkeep-switch.min.js",
  "localkeep.html",
  "localkeep.min.js",
  "localkeep.tgz",
];

describe("release.yml", () => {
  interface Job {
    needs?: string;
    if?: string;
    uses?: string;
    permissions?: Record<string, string>;
    steps?: { uses?: string; run?: string; with?: Record<string, unknown> }[];
  }
  const read = (file: string) => readFile(join(ROOT, ".github/workflows", file), "utf8");

  it("releases main only, once everything has passed, on GitHub then on npm", async () => {
    const text = await read("release.yml");
    const { jobs, permissions, on } = Bun.YAML.parse(text) as {
      jobs: Record<string, Job>;
      permissions: object;
      on: { push: object };
    };
    expect(on.push).toEqual({ branches: ["main"] });
    expect(jobs.ci?.uses).toBe("./.github/workflows/ci.yml");
    expect(jobs.github).toMatchObject({ needs: "ci", if: "github.ref == 'refs/heads/main'" });
    expect(jobs.npm?.needs).toBe("github");
    // Only the job that publishes may prove who it is, and nothing holds a token of npm.
    expect(permissions).toEqual({ contents: "read" });
    const rights = Object.entries(jobs).map(([name, job]) => [name, job.permissions]);
    expect(rights).toEqual([
      ["ci", undefined],
      ["github", { contents: "write" }],
      ["npm", { contents: "read", "id-token": "write" }],
    ]);
    expect(text).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./);
    // Nothing that another run left behind goes in a release.
    const steps = [...(jobs.github?.steps ?? []), ...(jobs.npm?.steps ?? [])];
    for (const { uses, with: options } of steps) {
      expect(uses ?? "").not.toContain("actions/cache");
      if (uses?.includes("setup-bun")) expect(options?.["no-cache"]).toBe(true);
      if (uses?.includes("setup-node")) expect(options?.["package-manager-cache"]).toBe(false);
    }
  });

  it("names a workflow that runs all the checks, and every action by its commit", async () => {
    const { jobs } = Bun.YAML.parse(await read("ci.yml")) as { jobs: Record<string, Job> };
    const runs = Object.values(jobs).flatMap(({ steps }) => (steps ?? []).map((s) => s.run ?? ""));
    for (const run of ["lint", "typecheck", "test", "test:e2e", "release:files"])
      expect(runs.some((r) => r.split(" ")[2] === run)).toBe(true);
    for (const file of await readdir(join(ROOT, ".github/workflows")))
      for (const [, action] of (await read(file)).matchAll(/uses: ([^.\s]\S*)/g))
        expect(action).toMatch(/@[0-9a-f]{40}$/);
  });

  it("can publish the package from here, or by hand", async () => {
    const {
      repository,
      publishConfig,
      private: hidden,
    } = await Bun.file(join(ROOT, "package.json")).json();
    expect(repository.url).toBe("git+https://github.com/maxgfr/localkeep.git");
    // With `provenance`, publishing by hand would fail; trusted publishing adds it by itself.
    expect(publishConfig).toEqual({ access: "public" });
    expect(hidden).toBeUndefined();
  });
});

describe("a release", () => {
  let dir = "";
  const command = async (name: string, script: string) => {
    await writeFile(join(dir, "bin", name), `#!/usr/bin/env bash\nset -euo pipefail\n${script}`);
    await chmod(join(dir, "bin", name), 0o755);
  };
  const release = async (env: Record<string, string | undefined> = {}, script = "release.sh") => {
    await rm(join(dir, "calls"), { force: true });
    const done = Bun.spawnSync(["bash", `scripts/${script}`], {
      cwd: dir,
      env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE: dir, ...env },
    });
    const calls = await readFile(join(dir, "calls"), "utf8").catch(() => "");
    return { code: done.exitCode, calls, out: done.stdout.toString() };
  };
  const about = async (tag: string) => {
    const file = await readFile(join(dir, "releases", tag), "utf8").catch(() => "null");
    return JSON.parse(file) as { isDraft: boolean; assets: string[]; target: string } | null;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "localkeep-release-"));
    await mkdir(join(dir, "bin"));
    await mkdir(join(dir, "scripts"));
    for (const script of ["release.sh", "publish-npm.sh"])
      await cp(join(ROOT, "scripts", script), join(dir, "scripts", script));
    await command(
      "gh",
      `echo "gh $*" >> "$FAKE/calls"
[ "$1" = release ]; action=$2; at="$FAKE/releases/$3"; shift 3
[ "$action" = create ] || [ -f "$at" ] || { echo "release not found" >&2; exit 1; }
case "$action" in
  view) jq -r .isDraft "$at" ;;
  delete) rm "$at" ;;
  download) [ "$*" = "--pattern localkeep.tgz --dir release" ]; echo "from the release" > release/localkeep.tgz ;;
  edit) [ "$*" = --draft=false ]; [ -z "\${FAIL_EDIT:-}" ]; jq '.isDraft = false' "$at" > "$at.next"; mv "$at.next" "$at" ;;
  create)
    [ ! -e "$at" ]; files=(); draft=false; target=
    while [ $# -gt 0 ]; do case "$1" in
      --draft) draft=true ;;
      --title) shift ;;
      --target) shift; target=$1 ;;
      --*) ;;
      *) files+=("$1") ;;
    esac; shift; done
    jq -n --argjson draft "$draft" --arg target "$target" '{isDraft: $draft, target: $target, assets: []}' > "$at"
    for file in "\${files[@]}"; do
      [ -f "$file" ]; name=$(basename "$file"); [ "$name" != "\${FAIL_UPLOAD:-}" ]
      jq --arg name "$name" '.assets += [$name]' "$at" > "$at.next"; mv "$at.next" "$at"
    done ;;
esac
`,
    );
    await command(
      "bun",
      `echo "bun $*" >> "$FAKE/calls"
[ "$*" = "run release:files" ]; mkdir -p release dist
touch release/localkeep.tgz dist/localkeep{,-pqbox,-switch}.min.js dist/localkeep.html dist/localkeep-courier.js
`,
    );
    await command(
      "npm",
      `[ "$*" != --version ] || { echo "\${NPM:-12.0.0}"; exit; }
echo "npm $*: $(cat "$2")" >> "$FAKE/calls"
`,
    );
    await command(
      "curl",
      `[ "\${!#}" = https://registry.npmjs.org/localkeep ]
[ "\${STATUS:-200}" != none ] || exit 6
while [ "$1" != --output ]; do shift; done
echo '{"versions":{"1.0.0":{},"1.1.0":{}}}' > "$2"; printf '%s' "\${STATUS:-200}"
`,
    );
    await command("git", `[ "$*" = "rev-parse HEAD" ]; echo abc123\n`);
  });
  beforeEach(async () => {
    await rm(join(dir, "releases"), { recursive: true, force: true });
    await mkdir(join(dir, "releases"));
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "1.2.0" }));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it("holds every file, at the commit that was tested, and is made once", async () => {
    expect((await release()).code).toBe(0);
    const made = await about("v1.2.0");
    expect(made).toMatchObject({ isDraft: false, target: "abc123" });
    expect(made?.assets.toSorted()).toEqual(ASSETS);
    const again = await release();
    expect(again.code).toBe(0);
    expect(again.calls).toMatch(/^gh release view .*\n$/);
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "1.3.0" }));
    expect((await release()).code).toBe(0);
    expect(await about("v1.3.0")).toMatchObject({ isDraft: false });
  });

  it("never shows half-made, and the next run ends it", async () => {
    for (const failure of [{ FAIL_UPLOAD: "localkeep.html" }, { FAIL_EDIT: "yes" }]) {
      expect((await release(failure)).code).not.toBe(0);
      expect(await about("v1.2.0")).toMatchObject({ isDraft: true });
      expect((await release()).code).toBe(0);
      const made = await about("v1.2.0");
      expect(made?.isDraft).toBe(false);
      expect(made?.assets.toSorted()).toEqual(ASSETS);
      await rm(join(dir, "releases/v1.2.0"));
    }
  });

  it("goes on npm as the very file of the GitHub release, once", async () => {
    await release();
    const published = await release({}, "publish-npm.sh");
    expect(published.code).toBe(0);
    expect(published.calls).toContain("npm publish ./release/localkeep.tgz: from the release");
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "1.1.0" }));
    expect(await release({}, "publish-npm.sh")).toMatchObject({ code: 0, calls: "" });
  });

  it("waits for a first version by hand, and fails when npm does not say what it has", async () => {
    await release();
    const first = await release({ STATUS: "404" }, "publish-npm.sh");
    expect(first).toMatchObject({ code: 0, calls: "" });
    expect(first.out).toContain("::notice::");
    for (const env of [
      { STATUS: "503" },
      { STATUS: "none" },
      { NPM: "11.5.0" },
      { NPM: "9.9.9" },
    ]) {
      const failed = await release(env, "publish-npm.sh");
      expect(failed.code).not.toBe(0);
      expect(failed.calls).toBe("");
    }
    expect((await release({ NPM: "11.5.1" }, "publish-npm.sh")).code).toBe(0);
  });
});
