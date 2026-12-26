// Tests deploy/auto-deploy.sh's decisions on a real git repository, with stub docker, systemctl, deploy.sh and
// notifier (no containers).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("./auto-deploy.sh", import.meta.url));
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
// A GIT_DIR in the parent's environment would point these calls at the real checkout.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "auto-deploy-test-"));
  dirs.push(dir);
  const at = (name) => join(dir, name), origin = at("origin"), repo = at("repo");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: cleanEnv, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  let n = 0; // a message of its own: two equal commits within a second would share a sha
  const commit = () => { git(origin, "commit", "-q", "--allow-empty", "-m", `c${++n}`); return git(origin, "rev-parse", "HEAD"); };
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  mkdirSync(join(origin, "deploy", "systemd"), { recursive: true });
  writeFileSync(join(origin, "deploy", "systemd", "x.timer"), "unit\n");
  git(origin, "add", ".");
  const old = commit();
  git(dir, "clone", "-q", origin, repo);
  mkdirSync(at("units"));
  writeFileSync(at("units/x.timer"), "unit\n");
  const tag = (sha) => `side-income-web:${sha.slice(0, 7)}`;
  const setImage = (sha) => writeFileSync(at("env"), `APP_IMAGE=${tag(sha)}\n`);
  setImage(old);
  const stub = (name, body) => writeFileSync(at(name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub("docker", `echo "$*" >> "${at("docker.log")}"
case "$1 $2" in
  "manifest inspect") [[ -z "$FAKE_TERM" ]] || kill -TERM "$PPID"; [[ -z "$FAKE_NO_IMAGE" ]] ;;
  "image ls") printf '%s\\n' $FAKE_IMAGES ;;
esac`);
  stub("systemctl", 'echo "${FAKE_DAILY:-inactive}"');
  stub("timeout", 'shift; exec "$@"');
  stub("notify", `[[ -z "$FAKE_NOTIFY_FAIL" ]] && echo "$1" >> "${at("notes.log")}"`);
  stub("deploy", `echo "$1" >> "${at("deploys.log")}"
[[ -n "$FAKE_STATUS" ]] && exit "$FAKE_STATUS"
[[ -n "$FAKE_KILL" ]] && kill -9 "$PPID"
echo "APP_IMAGE=side-income-web:\${1:0:7}" > "${at("env")}"`);
  const lines = (name) => (existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : []);
  const run = (env = {}, ...args) => {
    const r = spawnSync("bash", [script, ...args], { encoding: "utf8", timeout: 20_000, env: {
      ...cleanEnv, REPO: repo, ENV_FILE: at("env"), STATE_DIR: at("state"), UNIT_DIR: at("units"), DOCKER: at("docker"), SYSTEMCTL: at("systemctl"), TIMEOUT: at("timeout"),
      DEPLOY: at("deploy"), NOTIFY_COMMAND: at("notify"), CLOCK: "1400", NOW: "100000", ...env } });
    return { status: r.status, stderr: r.stderr, deploys: lines("deploys.log"), notes: lines("notes.log"), docker: lines("docker.log") };
  };
  return { dir, origin, old, git, commit, setImage, tag, run };
}

test("deploys a new main commit once its image exists, and once only", () => {
  const t = setup(), sha = t.commit();
  assert.deepEqual(t.run({ FAKE_NO_IMAGE: "1" }).deploys, []);
  const r = t.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([r.deploys, r.notes], [[sha], []]);
  assert.deepEqual(t.run().deploys, [sha]);
});

test("does nothing when main is what runs", () => {
  const t = setup();
  assert.deepEqual([t.run().deploys, t.run().notes], [[], []]);
});

test("a rollback by hand stays until main moves", () => {
  const t = setup(), sha = t.commit();
  t.run();
  t.setImage(t.old);
  assert.deepEqual(t.run().deploys, [sha]);
  const next = t.commit();
  assert.deepEqual(t.run().deploys, [sha, next]);
});

test("tells about a failed deploy and does not try it again", () => {
  const t = setup(), sha = t.commit();
  assert.equal(t.run({ FAKE_STATUS: "1" }).status, 1);
  const r = t.run();
  assert.deepEqual(r.deploys, [sha]);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /失敗/);
});

test("tries again when deploy.sh could not start (75)", () => {
  const t = setup(), sha = t.commit();
  assert.equal(t.run({ FAKE_STATUS: "75" }).status, 0);
  const r = t.run();
  assert.deepEqual([r.deploys, r.notes], [[sha, sha], []]);
});

test("refuses a main that does not contain what runs, and says so once", () => {
  const t = setup(), ahead = t.commit();
  t.run();
  t.git(t.origin, "reset", "-q", "--hard", t.old);
  t.commit(); // same parent as `ahead`, so not a descendant
  t.run();
  const r = t.run();
  assert.deepEqual(r.deploys, [ahead]);
  assert.equal(r.notes.length, 1);
});

test("waits near the scheduled runs and while the daily run is active", () => {
  const t = setup(), sha = t.commit();
  for (const CLOCK of ["0845", "0915", "0929", "1045", "1104"]) assert.deepEqual(t.run({ CLOCK }).deploys, [], CLOCK);
  for (const FAKE_DAILY of ["activating", "active", "deactivating"]) assert.deepEqual(t.run({ FAKE_DAILY }).deploys, [], FAKE_DAILY);
  assert.deepEqual(t.run({ CLOCK: "0008", FAKE_DAILY: "failed" }).deploys, [sha]);
});

for (const [what, env] of [["CI publishes nothing", { FAKE_NO_IMAGE: "1" }], ["the pull keeps failing", { FAKE_STATUS: "75" }]]) test(`tells once when ${what} for two hours`, () => {
  const t = setup();
  t.commit();
  for (const NOW of ["100000", "107000"]) assert.deepEqual(t.run({ ...env, NOW }).notes, []);
  for (const NOW of ["107300", "107600"]) assert.equal(t.run({ ...env, NOW }).notes.length, 1);
});

test("a deploy that was cut off is told once and stops automatic deploys until a person clears it", () => {
  const t = setup(), sha = t.commit();
  t.run({ FAKE_KILL: "1" });
  const next = t.commit();
  t.run();
  const r = t.run();
  assert.deepEqual(r.deploys, [sha]);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /中斷/);
  rmSync(join(t.dir, "state", "deploying"));
  assert.deepEqual(t.run().deploys, [sha, next]);
});

test("a run stopped by a signal is not a check", () => {
  const t = setup();
  t.commit();
  assert.equal(t.run({ FAKE_TERM: "1" }).status, 143);
  assert.ok(!existsSync(join(t.dir, "state", "checked")));
});

test("tells even when the state directory cannot be written", () => {
  const t = setup();
  t.run();
  chmodSync(join(t.dir, "state"), 0o555);
  const r = t.run({ NOW: "107300" }, "check-stale");
  chmodSync(join(t.dir, "state"), 0o755);
  assert.equal(r.notes.length, 1);
});

test("a retried commit starts a new wait", () => {
  const t = setup();
  t.commit();
  t.run({ FAKE_NO_IMAGE: "1" });
  assert.equal(t.run({ FAKE_STATUS: "1" }).notes.length, 1);
  rmSync(join(t.dir, "state", "attempted"));
  assert.equal(t.run({ FAKE_NO_IMAGE: "1", NOW: "190000" }).notes.length, 1);
});

test("leaves a migration that removes something to a person, and says so once", () => {
  const t = setup();
  mkdirSync(join(t.origin, "web", "drizzle-pg"), { recursive: true });
  writeFileSync(join(t.origin, "web", "drizzle-pg", "0009.sql"), "-- contract: unused since abc\nALTER TABLE x DROP COLUMN y;\n");
  t.git(t.origin, "add", ".");
  t.commit();
  t.run();
  const r = t.run();
  assert.deepEqual(r.deploys, []);
  assert.equal(r.notes.length, 1);
});

test("a message that was not delivered is sent by a later run", () => {
  const t = setup();
  t.commit();
  assert.deepEqual(t.run({ FAKE_STATUS: "1", FAKE_NOTIFY_FAIL: "1" }).notes, []);
  assert.equal(t.run().notes.length, 1);
  assert.equal(t.run().notes.length, 1);
});

test("a run that ends in an error is not a check, so check-stale tells", () => {
  const t = setup();
  t.run();
  writeFileSync(join(t.dir, "env"), "APP_IMAGE=side-income-web:local\n");
  assert.notEqual(t.run({ NOW: "107300" }).status, 0);
  assert.equal(t.run({ NOW: "107400" }, "check-stale").notes.length, 1);
});

test("removes this project's older images, keeping the running ones and the rollback target", () => {
  const t = setup(), sha = t.commit(), now = t.tag(sha), prev = t.tag(t.old);
  const r = t.run({ FAKE_IMAGES: [now, `${now}-browser`, prev, `${prev}-stealth`, "side-income-web:abc1234", "side-income-web:abc1234-browser"].join(" ") });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.docker.filter((l) => l.startsWith("rmi")), ["rmi side-income-web:abc1234", "rmi side-income-web:abc1234-browser"]);
});

test("tells when an installed unit file differs from the deployed one", () => {
  const t = setup();
  t.commit();
  writeFileSync(join(t.dir, "units", "x.timer"), "older\n");
  assert.match(t.run().notes.join(), /x\.timer/);
});

test("check-stale tells when no check has succeeded for two hours, and only then", () => {
  const t = setup();
  t.run();
  assert.deepEqual(t.run({ NOW: "107000" }, "check-stale").notes, []);
  const r = t.run({ NOW: "107300" }, "check-stale");
  assert.equal(r.status, 0);
  assert.equal(r.notes.length, 1);
});
