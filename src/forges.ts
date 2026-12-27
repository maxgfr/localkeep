import { type Bytes, b64, concat, digest, fromB64, hex, utf8 } from "./bytes.js";
import { asKeepError, KeepError } from "./errors.js";
import {
  type Answer,
  type Ask,
  ask,
  encodePart,
  encodePath,
  json,
  type Net,
  REST_MS,
  RETRIES,
  refused,
} from "./net.js";
import type { Remote, RemoteFile } from "./remote.js";
import { filePath, partPath } from "./target.js";
import type { GiteaTarget, GitlabTarget } from "./types.js";

/** Git servers other than GitHub. Neither tells all its refusals apart by their status: the file does. */

const JSON_BODY = { "content-type": "application/json" };
/** Nobody wants a pipeline for each sync. */
const message = (app: string) => `chore: sync ${app} [skip ci]`;

// --- Gitea, Forgejo, Codeberg ---

interface GiteaFile {
  type?: string;
  sha?: string;
  content?: string | null;
  encoding?: string | null;
}

/** What git calls these bytes, in a repository of the format of `like`, another of its names. */
async function blobOf(bytes: Uint8Array, like: string): Promise<string> {
  const whole = concat(utf8(`blob ${bytes.length}\0`), bytes);
  return hex(
    like.length === 64
      ? await digest(whole)
      : new Uint8Array(await crypto.subtle.digest("SHA-1", whole as Bytes)),
  );
}

export function giteaRemote(t: GiteaTarget, app: string, net: Net): Remote {
  const call = (path: string, a: Partial<Ask> = {}) =>
    ask(net, `${t.url}/api/v1/repos/${t.repo}${path}`, {
      method: "GET",
      ...a,
      headers: { authorization: `token ${t.token}`, ...(a.body ? JSON_BODY : {}) },
    });
  const contents = (path: string) => `/contents/${encodePath(path)}`;
  const get = async (path: string): Promise<RemoteFile | undefined> => {
    for (let i = 0; ; i++) {
      const found = await call(contents(path));
      if (found.status === 404) return undefined;
      if (!found.ok) throw refused(found);
      const f = json<GiteaFile | [] | null>(found);
      // An empty repository, for Forgejo.
      if (!f || (Array.isArray(f) && f.length === 0)) return undefined;
      if (!("type" in f) || f.type !== "file" || !f.sha) throw new KeepError("not-found");
      if (f.encoding === "base64" && f.content)
        return { bytes: fromB64(f.content), version: f.sha };
      // Over what the server puts in JSON, the contents come apart, by name: they must be those of this version.
      const raw = await call(`/raw/${encodePath(path)}`);
      if (raw.ok && (await blobOf(raw.bytes, f.sha)) === f.sha)
        return { bytes: raw.bytes, version: f.sha };
      if (!raw.ok && raw.status !== 404) throw refused(raw);
      if (i === RETRIES) throw new KeepError("busy");
      await net.rest(REST_MS);
    }
  };
  const put = (path: string, bytes: Uint8Array, version?: string) =>
    call(contents(path), {
      method: version === undefined ? "POST" : "PUT",
      body: JSON.stringify({
        message: message(app),
        content: b64(bytes),
        ...(version === undefined ? {} : { sha: version }),
      }),
    });
  /**
   * Whether a refusal may come from another commit: the version is no longer that one, or git did not take the push
   * because of one made at the same moment. That is a 403 in Gitea and an error of its own in others.
   */
  const raced = (a: Answer) =>
    [404, 409, 422, 500].includes(a.status) ||
    (a.status === 403 && !/scope|protected|permission|not allowed/i.test(a.text()));
  const main = filePath(t, app);
  return {
    async read() {
      const repo = await call("");
      if (!repo.ok) throw refused(repo);
      const about = json<{
        private?: boolean;
        internal?: boolean;
        permissions?: { push?: boolean };
      }>(repo);
      // `internal`: open to everyone who has an account there.
      if (!about.private || about.internal) throw new KeepError("public");
      if (about.permissions?.push === false) throw new KeepError("forbidden");
      return get(main);
    },
    async write(bytes, version) {
      /** The last answer that does not tell whether it was written. */
      let unsure: number | undefined;
      for (let i = 0; ; i++) {
        const a = await put(main, bytes, version);
        if (a.ok) return;
        if (!raced(a)) throw refused(a);
        if (a.status >= 500) unsure = a.status;
        const now = await get(main).then(
          (found) => found?.version,
          (error) => {
            // Nor does this one tell, be it the conflict of another.
            throw unsure && asKeepError(error).code === "conflict"
              ? new KeepError("server", String(error), unsure)
              : error;
          },
        );
        if (now !== version) {
          if (now && (await blobOf(bytes, now)) === now) return;
          throw new KeepError("conflict", "conflict", unsure ?? a.status);
        }
        if (i === RETRIES) throw a.status === 422 ? new KeepError("server") : refused(a);
        await net.rest(REST_MS);
      }
    },
    async readPart(name) {
      return (await get(partPath(t, app, name)))?.bytes;
    },
    async writePart(name, bytes) {
      for (let i = 0; ; i++) {
        const a = await put(partPath(t, app, name), bytes);
        if (a.ok) return;
        if (!raced(a)) throw refused(a);
        // Already there: an earlier try whose answer was lost.
        if (await get(partPath(t, app, name))) return;
        if (i === RETRIES) throw refused(a);
        await net.rest(REST_MS);
      }
    },
    // git takes no push that does not start from the last commit; each try would stay as a commit.
    async check() {},
  };
}

// --- GitLab ---

/**
 * GitLab compares `last_commit_id`, then commits on whatever the branch has become: a commit between the two would be
 * written over. So the version of the file is also the name of an empty file beside it, `turn-<blob>`, which each write
 * replaces in the same commit. Git does that part in one go: once a device has taken the turn, there is none for another.
 */
export function gitlabRemote(t: GitlabTarget, app: string, net: Net): Remote {
  const call = (path: string, a: Partial<Ask> = {}) =>
    ask(net, `${t.url}/api/v4/projects/${encodeURIComponent(t.repo)}${path}`, {
      method: "GET",
      ...a,
      headers: { authorization: `Bearer ${t.token}`, ...(a.body ? JSON_BODY : {}) },
    });
  /** As it is stored: in JSON, GitLab gives the text it takes the bytes for. */
  const file = async (path: string, method: "GET" | "HEAD", ref = "HEAD") => {
    const a = await call(`/repository/files/${encodePart(path)}/raw?ref=${ref}`, { method });
    if (a.status === 404) return undefined;
    if (!a.ok) throw refused(a);
    return a;
  };
  /** `<last commit>:<git's name of the contents>` */
  const versionOf = ({ headers }: Answer) => {
    const commit = headers.get("x-gitlab-last-commit-id");
    const blob = headers.get("x-gitlab-blob-id");
    if (!commit || !blob) throw new KeepError("no-version");
    return `${commit}:${blob}`;
  };
  const get = async (path: string): Promise<RemoteFile | undefined> => {
    const a = await file(path, "GET");
    return a && { bytes: a.bytes, version: versionOf(a) };
  };
  /** The version alone. */
  const peek = async (path: string, ref?: string): Promise<string | undefined> => {
    const a = await file(path, "HEAD", ref);
    return a && versionOf(a);
  };

  let branch: string | undefined;
  const open = async () => {
    const project = await call("");
    if (!project.ok) throw refused(project);
    const about = json<{ visibility?: string; default_branch?: string | null }>(project);
    if (about.visibility !== "private") throw new KeepError("public");
    branch = about.default_branch || "main";
    return branch;
  };
  /** The last commit; undefined in an empty repository. */
  const lastCommit = async () => {
    const name = encodeURIComponent(branch ?? (await open()));
    const a = await call(`/repository/commits/${name}?stats=false`);
    if (a.status === 404) return undefined;
    if (!a.ok) throw refused(a);
    return json<{ id: string }>(a).id;
  };
  type Action = { action: string; file_path: string; [more: string]: string };
  const commit = async (...actions: Action[]) =>
    call("/repository/commits?stats=false", {
      method: "POST",
      body: JSON.stringify({
        branch: branch ?? (await open()),
        commit_message: message(app),
        actions,
      }),
    });
  /** Every refusal is a 400 with a sentence; this one never gets better. */
  const denied = (a: Answer) => a.status === 400 && /not allowed|protected/i.test(a.text());
  const failure = (a: Answer) =>
    denied(a) ? new KeepError("forbidden", "forbidden (400)", 400) : refused(a);
  const content = (bytes: Uint8Array) => ({ content: b64(bytes), encoding: "base64" });

  const main = filePath(t, app);
  const turn = (blob: string): Action => ({
    action: "create",
    file_path: partPath(t, app, `turn-${blob}`),
    content: "",
  });
  return {
    async read() {
      await open();
      return get(main);
    },
    async write(bytes, version) {
      const [last = "", blob = ""] = version?.split(":") ?? [];
      const next = turn(await blobOf(bytes, blob));
      const actions: Action[] =
        version === undefined
          ? [{ action: "create", file_path: main, ...content(bytes) }, next]
          : [
              { action: "update", file_path: main, last_commit_id: last, ...content(bytes) },
              { action: "delete", file_path: turn(blob).file_path },
              next,
            ];
      for (let i = 0; ; i++) {
        const a = await commit(...actions);
        if (a.ok) return;
        if (a.status !== 400 || denied(a)) throw failure(a);
        // All seen in one commit: a server may be late, by more for one file than for another.
        const at = await lastCommit();
        const seen = async (path: string) => (at ? peek(path, at) : undefined);
        if ((await seen(main)) !== version) throw new KeepError("conflict", "conflict", 400);
        if (i === RETRIES) throw refused(a);
        if (version !== undefined && !(await seen(turn(blob).file_path))) {
          // Put back by hand, without its turn: made again under a number that serves once, that git gives to one device.
          // One that is late, or that saw an old commit, must not bring back a turn that was taken since.
          const again = (n: number) => partPath(t, app, `again-${last}-${n}`);
          let n = 1;
          while (await seen(again(n))) n++;
          const made = await commit(turn(blob), { ...turn(blob), file_path: again(n) });
          if (!made.ok && made.status !== 400) throw failure(made);
        } else await net.rest(REST_MS);
      }
    },
    async readPart(name) {
      return (await get(partPath(t, app, name)))?.bytes;
    },
    async writePart(name, bytes) {
      const path = partPath(t, app, name);
      for (let i = 0; ; i++) {
        const a = await commit({ action: "create", file_path: path, ...content(bytes) });
        if (a.ok) return;
        if (a.status !== 400 || denied(a)) throw failure(a);
        // Already there: an earlier try whose answer was lost.
        if (await peek(path)) return;
        if (i === RETRIES) throw refused(a);
        await net.rest(REST_MS);
      }
    },
    // Git settles it, as above; each try would stay as a commit.
    async check() {},
  };
}
