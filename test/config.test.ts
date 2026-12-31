import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, loadConfig, readConfigFile } from "../src/config.ts";

const defaults = { port: 4777, host: "127.0.0.1", token: undefined, allowedHosts: [], debug: false };

test("config precedence: env > plugin options > pixel-office.json > defaults", () => {
  assert.deepEqual(loadConfig({}, {}, {}), defaults);
  assert.deepEqual(loadConfig({}, {}, { port: 5000, host: "0.0.0.0", token: "file" }), { ...defaults, port: 5000, host: "0.0.0.0", token: "file" });
  assert.deepEqual(loadConfig({ port: 6000, token: "opt" }, {}, { port: 5000, host: "0.0.0.0", token: "file" }), {
    ...defaults,
    port: 6000,
    host: "0.0.0.0",
    token: "opt",
  });
  assert.deepEqual(loadConfig({ port: 6000 }, { PIXEL_OFFICE_PORT: "7000", PIXEL_OFFICE_TOKEN: "env" }, { token: "file" }), {
    ...defaults,
    port: 7000,
    token: "env",
  });
  assert.equal(loadConfig({}, { PIXEL_OFFICE_PORT: "99999" }, {}).port, 4777);
});

test("allowedHosts and debug accept lists, strings and flags", () => {
  assert.deepEqual(loadConfig({}, { PIXEL_OFFICE_ALLOWED_HOSTS: "box.tail1.ts.net, nas.local" }, {}).allowedHosts, ["box.tail1.ts.net", "nas.local"]);
  assert.deepEqual(loadConfig({}, {}, { allowedHosts: ["a.example"] }).allowedHosts, ["a.example"]);
  assert.equal(loadConfig({}, { PIXEL_OFFICE_DEBUG: "1" }, {}).debug, true);
  assert.equal(loadConfig({}, { PIXEL_OFFICE_DEBUG: "0" }, { debug: true }).debug, false);
  assert.equal(loadConfig({}, {}, { debug: true }).debug, true);
});

test("unusable ports fall through to the next source", () => {
  assert.equal(loadConfig({}, { PIXEL_OFFICE_PORT: "" }, { port: 5000 }).port, 5000);
  assert.equal(loadConfig({ port: "nope" }, {}, { port: "5000" }).port, 5000);
});

test("config file: BOM is accepted, broken content is reported and never overwritten by the installer", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pixel-office-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { XDG_CONFIG_HOME: home };
  const file = join(home, "opencode", CONFIG_FILE);
  const errors: string[] = [];
  const read = () => readConfigFile(env, (m) => errors.push(m));

  assert.deepEqual(read(), {});
  assert.deepEqual(errors, [], "a missing file is normal");
  mkdirSync(join(home, "opencode"));
  writeFileSync(file, '\uFEFF{ "port": 5000 }');
  assert.deepEqual(read(), { port: 5000 });
  assert.deepEqual(errors, []);

  const broken = '{ "token": "keep-me", }';
  writeFileSync(file, broken);
  assert.deepEqual(read(), {});
  assert.match(errors[0], /pixel-office\.json/);
  const res = spawnSync(process.execPath, ["scripts/install.ts", "--port", "4800"], { env: { ...process.env, ...env }, encoding: "utf8" });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Nothing was changed/);
  assert.equal(readFileSync(file, "utf8"), broken);
  assert.equal(existsSync(join(home, "opencode", "plugins")), false);
});
