// install-instance.mjs: `mnemosyne install` (mnemosyne#101 mn-06, covers mnemosyne#100).
//
// One command sets up a program's own instance on this machine:
//
//   <home>/                    created, with the instance layout (instance.mjs)
//   <home>/config.toml         seeded once, collections prefixed for this home
//   <home>/secrets/api-token   the API token   (0600; dir 0700; never printed)
//   <home>/secrets/admin-token the admin token (same)
//   <home>/layers.json         a default layer file when the home has none
//   <home>/install.json        what was installed: service name, port, local-only
//   a user service             systemd user unit (Linux) or LaunchAgent (macOS)
//                              that runs src/server.mjs --home <home> --host 127.0.0.1
//
// Tokens come from the secret store: --api-token-file / --admin-token-file
// name files the store dropped (e.g. Portunus inject), or --tokens-from-env
// takes MNEMOSYNE_API_TOKEN / MNEMOSYNE_ADMIN_TOKEN as injected into this
// process. With neither, an existing token in the home is kept, and a missing
// one is generated (32 random bytes). A token is never printed or written
// anywhere but its 0600 file; the unit names no token, the server and the
// clients read them from the home (api-auth.mjs).
//
// Running it again changes nothing that is already right: the same home, the
// same tokens, the same unit (one service, found by name or by its --home),
// the same layer file. The bind address is always a loopback one.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SECRETS_DIR, TOKEN_FILES, homeTokenPath, isLoopbackHost } from "./api-auth.mjs";
import { DEFAULT_PORT, INSTALL_FILE, prepareHome, readInstallRecord, resolveInstance } from "./instance.mjs";
import { LAYER_FILE, NAME_RE, NAME_RULE, layerFilePath, validateLayerFile } from "./layer-file.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER_SCRIPT = path.join(REPO_ROOT, "src", "server.mjs");
const SERVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export class InstallError extends Error {
  constructor(message) {
    super(message);
    this.usage = true;
  }
}

function nonEmpty(v) {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

/** Atomic 0600 write: a reader sees the old file or the new one, never half of one. */
function writePrivate(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

function readQuiet(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Writes `text` to `file` only when it differs. Returns "created" | "updated" | "unchanged". */
function writeIfChanged(file, text, { mode = 0o644 } = {}) {
  const current = readQuiet(file);
  if (current === text) return "unchanged";
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, text, { encoding: "utf8", mode });
  renameSync(tmp, file);
  return current === null ? "created" : "updated";
}

function readTokenSource(file, what) {
  let text;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (e) {
    throw new InstallError(`${what} ${file} could not be read: ${e.code || e.message}`);
  }
  if (!text) throw new InstallError(`${what} ${file} is empty`);
  if (/\s/.test(text)) throw new InstallError(`${what} ${file} holds more than one word; a token is one line with no spaces`);
  return text;
}

/**
 * Puts one token in place. `given` is the secret store's value (or null).
 * Returns { path, source: "secret-store" | "kept" | "generated", changed }.
 */
function placeToken(home, kind, given) {
  const file = homeTokenPath(home, kind);
  const current = (readQuiet(file) || "").trim();
  if (given) {
    if (current === given) return { path: file, source: "secret-store", changed: false };
    writePrivate(file, `${given}\n`);
    return { path: file, source: "secret-store", changed: true };
  }
  if (current) {
    chmodSync(file, 0o600);
    return { path: file, source: "kept", changed: false };
  }
  writePrivate(file, `${randomBytes(32).toString("base64url")}\n`);
  return { path: file, source: "generated", changed: true };
}

/** The default layer file: a quick and a subject layer the named program writes. */
export function defaultLayerFile({ program, owner }) {
  return {
    ...(owner ? { owner } : {}),
    programs: [program],
    layers: [
      { name: "quick", level: "quick", writers: [program], description: "words: exact and near-exact" },
      { name: "subject", level: "subject", writers: [program], description: "meaning plus words: a short summary and a link" },
    ],
  };
}

function quoteSystemd(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** The server command line the service runs. */
export function serviceCommand({ nodePath = process.execPath, serverPath = SERVER_SCRIPT, home, host, port }) {
  return [nodePath, serverPath, "--home", home, "--host", host, "--port", String(port)];
}

/** A systemd user unit. Names no token: the server reads them from <home>/secrets. */
export function systemdUnit({ name, home, command, localOnly }) {
  const lines = [
    "# Written by `mnemosyne install` (mnemosyne#101 mn-06). Running install again",
    "# rewrites this file only when something changed.",
    "[Unit]",
    `Description=Mnemosyne instance ${name} (home ${home})`,
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${command.map(quoteSystemd).join(" ")}`,
    `Environment=${quoteSystemd(`MNEMOSYNE_HOME=${home}`)}`,
    ...(localOnly ? ["Environment=MNEMOSYNE_LOCAL_ONLY=1"] : []),
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ];
  return lines.join("\n");
}

/** A macOS LaunchAgent plist, the same service for launchd. */
export function launchdPlist({ name, home, command, localOnly }) {
  const env = { MNEMOSYNE_HOME: home, ...(localOnly ? { MNEMOSYNE_LOCAL_ONLY: "1" } : {}) };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<!-- Written by `mnemosyne install` (mnemosyne#101 mn-06). -->',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${escapeXml(name)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...command.map((a) => `    <string>${escapeXml(a)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(env).map(([k, v]) => `    <key>${k}</key><string>${escapeXml(v)}</string>`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><true/>",
    `  <key>StandardOutPath</key><string>${escapeXml(path.join(home, "logs", "service.out.log"))}</string>`,
    `  <key>StandardErrorPath</key><string>${escapeXml(path.join(home, "logs", "service.err.log"))}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Where the service file goes, by platform. */
export function defaultUnitDir(platform = process.platform, env = process.env) {
  if (platform === "darwin") return path.join(os.homedir(), "Library", "LaunchAgents");
  const base = nonEmpty(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), ".config");
  return path.join(base, "systemd", "user");
}

function unitFileName(name, platform) {
  return platform === "darwin" ? `${name}.plist` : `${name}.service`;
}

/**
 * Another service file in `unitDir` that already runs this home, under a
 * different name: reused, so there is never a second service for one home.
 */
function findServiceForHome(unitDir, home, platform) {
  let entries;
  try {
    entries = readdirSync(unitDir);
  } catch {
    return null;
  }
  const ext = platform === "darwin" ? ".plist" : ".service";
  const marker = platform === "darwin" ? `<string>${escapeXml(home)}</string>` : null;
  for (const f of entries.sort()) {
    if (!f.startsWith("mnemosyne") || !f.endsWith(ext)) continue;
    const text = readQuiet(path.join(unitDir, f)) || "";
    if (!text.includes("mnemosyne install")) continue;
    const runsHome =
      platform === "darwin"
        ? text.includes(`<string>--home</string>`) && text.includes(marker)
        : new RegExp(`--home ${escapeRegExp(quoteSystemd(home))}( |$)`, "m").test(text);
    if (runsHome) return f.slice(0, -ext.length);
  }
  return null;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function defaultServiceName(home) {
  const base = path.basename(home).replace(/[^A-Za-z0-9_.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "home";
  return `mnemosyne-${base}`.slice(0, 64);
}

/** Runs the service manager. Returns { ran: [...commands], skipped?: reason }. */
function startService({ platform, name, unitPath, unitChanged, run }) {
  const ran = [];
  const call = (cmd, args) => {
    const r = run(cmd, args);
    ran.push([cmd, ...args].join(" "));
    if (r.error && r.error.code === "ENOENT") return { missing: true };
    if (r.status !== 0) {
      const why = String(r.stderr || r.stdout || "").trim().split("\n").slice(-1)[0] || `exit ${r.status}`;
      throw new InstallError(`${[cmd, ...args].join(" ")} failed: ${why}`);
    }
    return r;
  };
  if (platform === "darwin") {
    if (unitChanged) run("launchctl", ["unload", unitPath]);
    const r = call("launchctl", ["load", "-w", unitPath]);
    if (r.missing) return { ran, skipped: "launchctl not found" };
    return { ran };
  }
  if (platform !== "linux") return { ran, skipped: `no service manager support for ${platform}` };
  const reload = call("systemctl", ["--user", "daemon-reload"]);
  if (reload.missing) return { ran, skipped: "systemctl not found" };
  call("systemctl", ["--user", "enable", "--now", `${name}.service`]);
  // enable --now leaves a running service alone; a changed unit needs a restart.
  if (unitChanged) call("systemctl", ["--user", "restart", `${name}.service`]);
  return { ran };
}

function defaultRun(cmd, args) {
  return spawnSync(cmd, args, { encoding: "utf8", timeout: 30_000 });
}

/**
 * Installs (or re-checks) one instance. Options:
 *   home (required unless install.json says), port, host (loopback only),
 *   name (service name), program, owner, layerFileSource, localOnly (true |
 *   false | undefined = keep), apiTokenFile, adminTokenFile, tokensFromEnv,
 *   unitDir, platform, start (run the service manager; default true),
 *   env, nodePath, serverPath, run (cmd, args) -> spawnSync-like.
 * Returns a report with paths and what changed; never a token.
 */
export function installInstance(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  if (!nonEmpty(opts.home)) throw new InstallError("--home <dir> is required: the directory this instance keeps its state in");
  const home = path.resolve(String(opts.home).trim());

  const host = nonEmpty(opts.host) ? String(opts.host).trim() : "127.0.0.1";
  if (!isLoopbackHost(host) || host === "localhost") {
    throw new InstallError(`--host ${host}: an installed instance binds a loopback address only (127.0.0.1 or ::1)`);
  }

  const previous = readInstallRecord(home);

  let port = previous && Number.isInteger(previous.port) ? previous.port : DEFAULT_PORT;
  if (nonEmpty(opts.port)) {
    const text = String(opts.port).trim();
    if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
      throw new InstallError(`--port ${opts.port}: a service needs a fixed port (1-65535)`);
    }
    port = Number(text);
  }
  if (port === 3000) throw new InstallError("--port 3000 is reserved for the Multica frontend on this host; pick another");

  const program = nonEmpty(opts.program) ? String(opts.program).trim() : "owner";
  if (!NAME_RE.test(program)) throw new InstallError(`--program ${program}: use only ${NAME_RULE}`);
  const owner = nonEmpty(opts.owner) ? String(opts.owner).trim() : null;
  if (owner && !NAME_RE.test(owner)) throw new InstallError(`--owner ${owner}: use only ${NAME_RULE}`);

  const localOnly = opts.localOnly === undefined ? Boolean(previous && previous.local_only === true) : Boolean(opts.localOnly);

  // Token sources, read before anything is written so a bad source changes nothing.
  let givenApi = null;
  let givenAdmin = null;
  if (opts.tokensFromEnv) {
    givenApi = nonEmpty(env.MNEMOSYNE_API_TOKEN) ? String(env.MNEMOSYNE_API_TOKEN).trim() : null;
    givenAdmin = nonEmpty(env.MNEMOSYNE_ADMIN_TOKEN) ? String(env.MNEMOSYNE_ADMIN_TOKEN).trim() : null;
    if (!givenApi || !givenAdmin) {
      throw new InstallError("--tokens-from-env needs both MNEMOSYNE_API_TOKEN and MNEMOSYNE_ADMIN_TOKEN in the environment");
    }
  }
  if (nonEmpty(opts.apiTokenFile)) givenApi = readTokenSource(path.resolve(opts.apiTokenFile), "--api-token-file");
  if (nonEmpty(opts.adminTokenFile)) givenAdmin = readTokenSource(path.resolve(opts.adminTokenFile), "--admin-token-file");
  if (givenApi && givenAdmin && givenApi === givenAdmin) {
    throw new InstallError("the API token and the admin token are the same; the admin token must be its own secret");
  }

  let layerSource = null;
  if (nonEmpty(opts.layerFileSource)) {
    const src = path.resolve(opts.layerFileSource);
    let raw;
    try {
      raw = JSON.parse(readFileSync(src, "utf8"));
    } catch (e) {
      throw new InstallError(`--layer-file ${src}: ${e.code === "ENOENT" ? "not found" : e.message}`);
    }
    validateLayerFile(raw, src);
    layerSource = raw;
  }

  const unitDir = path.resolve(opts.unitDir || defaultUnitDir(platform, env));
  let name = nonEmpty(opts.name) ? String(opts.name).trim() : null;
  if (!name && previous && nonEmpty(previous.service_name)) name = previous.service_name;
  if (!name) name = findServiceForHome(unitDir, home, platform);
  if (!name) name = defaultServiceName(home);
  if (!SERVICE_NAME_RE.test(name)) throw new InstallError(`--name ${name}: use letters, digits, '.', '-' and '_' (1-64 characters)`);
  const other = previous && nonEmpty(previous.service_name) && previous.service_name !== name ? previous.service_name : null;
  if (other && existsSync(path.join(unitDir, unitFileName(other, platform)))) {
    throw new InstallError(
      `this home is already installed as service ${other}; run install without --name (or remove that service first)`
    );
  }

  // 1. The home and its layout (config.toml seeded once, vectors/ for the embedded store).
  mkdirSync(home, { recursive: true });
  const instance = resolveInstance({ argv: ["--home", home, "--host", host, "--port", String(port)], env: {} });
  const prepEnv = { ...env, MNEMOSYNE_HOME: home };
  for (const k of ["SWARM_MEMORY_CONFIG", "SWARM_MEMORY_GRAPH_DB", "MNEMOSYNE_NOTES_DIR"]) delete prepEnv[k];
  const prep = prepareHome(instance, prepEnv);

  // 2. Tokens.
  const secretsDir = path.join(home, SECRETS_DIR);
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(secretsDir, 0o700);
  const tokens = { api: placeToken(home, "api", givenApi), admin: placeToken(home, "admin", givenAdmin) };
  if (readQuiet(tokens.api.path).trim() === readQuiet(tokens.admin.path).trim()) {
    throw new InstallError(`${tokens.api.path} and ${tokens.admin.path} hold the same token; the admin token must be its own secret`);
  }

  // 3. The layer file: never overwritten once the home has one.
  const layerPath = layerFilePath(home);
  let layer;
  if (existsSync(layerPath)) {
    layer = { path: layerPath, created: false };
  } else {
    const content = layerSource || defaultLayerFile({ program, owner });
    validateLayerFile(content, layerPath);
    writeFileSync(layerPath, JSON.stringify(content, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    layer = { path: layerPath, created: true, from: layerSource ? path.resolve(opts.layerFileSource) : "default" };
  }

  // 4. The service file.
  const command = serviceCommand({ nodePath: opts.nodePath, serverPath: opts.serverPath, home, host, port });
  const unitPath = path.join(unitDir, unitFileName(name, platform));
  const unitText =
    platform === "darwin"
      ? launchdPlist({ name, home, command, localOnly })
      : systemdUnit({ name, home, command, localOnly });
  const unitState = writeIfChanged(unitPath, unitText);

  // 5. The install record (0600: it names paths, never a token).
  const record = {
    service_name: name,
    service_file: unitPath,
    platform,
    home,
    host,
    port,
    url: `http://${host.includes(":") ? `[${host}]` : host}:${port}`,
    local_only: localOnly,
    layer_file: layerPath,
    token_files: { api: tokens.api.path, admin: tokens.admin.path },
    installed_at: (previous && previous.installed_at) || new Date().toISOString(),
  };
  const recordPath = path.join(home, INSTALL_FILE);
  const prevComparable = previous ? JSON.stringify({ ...previous, updated_at: undefined }) : null;
  const nextComparable = JSON.stringify({ ...record, updated_at: undefined });
  const recordChanged = prevComparable !== nextComparable;
  if (recordChanged) writePrivate(recordPath, JSON.stringify({ ...record, updated_at: new Date().toISOString() }, null, 2) + "\n");

  // 6. Enable and start (or restart, when the unit changed).
  const service =
    opts.start === false
      ? { ran: [], skipped: "--no-start" }
      : startService({ platform, name, unitPath, unitChanged: unitState === "updated", run: opts.run || defaultRun });

  return {
    home,
    host,
    port,
    url: record.url,
    local_only: localOnly,
    config: prep.seeded ? { path: prep.config, seeded: true, prefix: prep.prefix } : { seeded: false },
    vector_backend: prep.vectorBackend.backend,
    tokens: {
      api: { path: tokens.api.path, source: tokens.api.source, changed: tokens.api.changed },
      admin: { path: tokens.admin.path, source: tokens.admin.source, changed: tokens.admin.changed },
    },
    layer_file: layer,
    service: { name, file: unitPath, file_state: unitState, ...service },
    install_record: { path: recordPath, changed: recordChanged },
    changed:
      Boolean(prep.seeded) ||
      tokens.api.changed ||
      tokens.admin.changed ||
      layer.created ||
      unitState !== "unchanged" ||
      recordChanged,
  };
}

export const INSTALL_USAGE = `usage: mnemosyne install --home <dir> [options]

Sets up one instance: the home, its API and admin tokens (0600 files under
<home>/secrets, never printed), a default layer file, and a user service
(systemd on Linux, launchd on macOS) bound to 127.0.0.1. Running it again
changes nothing that is already right.

  --home <dir>              the instance's state directory (required)
  --port <n>                fixed port (default 8477, or the installed one)
  --host <addr>             loopback only: 127.0.0.1 (default) or ::1
  --name <service>          service name (default mnemosyne-<home basename>)
  --program <name>          the program that writes the default layers (default owner)
  --owner <name>            the person the instance belongs to (default layer file)
  --layer-file <path>       copy this layer file in when the home has none
  --local-only              mark the instance local-only: it refuses to start with
                            a hosted embedder or vector host
  --no-local-only           clear the mark (otherwise the installed value is kept)
  --api-token-file <path>   the API token from the secret store (a file it dropped)
  --admin-token-file <path> the admin token from the secret store
  --tokens-from-env         take both tokens from MNEMOSYNE_API_TOKEN and
                            MNEMOSYNE_ADMIN_TOKEN as the secret store injected them
  --unit-dir <dir>          where the service file goes (default: the user unit dir)
  --no-start                write everything, but do not enable or start the service
  --json                    print the report as JSON

Clients on this machine: set MNEMOSYNE_URL to the printed URL and
MNEMOSYNE_HOME to the home; they read the tokens from <home>/secrets.`;

const VALUE_FLAGS = {
  "--home": "home",
  "--port": "port",
  "--host": "host",
  "--name": "name",
  "--program": "program",
  "--owner": "owner",
  "--layer-file": "layerFileSource",
  "--api-token-file": "apiTokenFile",
  "--admin-token-file": "adminTokenFile",
  "--unit-dir": "unitDir",
};

export function parseInstallArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--local-only") opts.localOnly = true;
    else if (arg === "--no-local-only") opts.localOnly = false;
    else if (arg === "--tokens-from-env") opts.tokensFromEnv = true;
    else if (arg === "--no-start") opts.start = false;
    else if (arg === "--json") opts.json = true;
    else {
      const eq = arg.indexOf("=");
      const flag = eq === -1 ? arg : arg.slice(0, eq);
      const key = VALUE_FLAGS[flag];
      if (!key) throw new InstallError(`unknown argument ${arg}\n\n${INSTALL_USAGE}`);
      let value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || (eq === -1 && String(value).startsWith("--"))) throw new InstallError(`${flag} needs a value`);
      opts[key] = String(value);
    }
  }
  return opts;
}

export function formatReport(r) {
  const lines = [
    `[mnemosyne install] ${r.changed ? "installed" : "already installed, nothing changed"}: ${r.service.name}`,
    `  home         ${r.home}${r.config.seeded ? ` (config seeded, prefix ${r.config.prefix})` : ""}`,
    `  address      ${r.url} (loopback only)${r.local_only ? ", local-only" : ""}`,
    `  api token    ${r.tokens.api.path} (${r.tokens.api.source}${r.tokens.api.changed ? ", written" : ""})`,
    `  admin token  ${r.tokens.admin.path} (${r.tokens.admin.source}${r.tokens.admin.changed ? ", written" : ""})`,
    `  layer file   ${r.layer_file.path} (${r.layer_file.created ? `created from ${r.layer_file.from}` : "kept"})`,
    `  service      ${r.service.file} (${r.service.file_state})`,
  ];
  if (r.service.skipped) lines.push(`  not started  ${r.service.skipped}`);
  else for (const c of r.service.ran) lines.push(`  ran          ${c}`);
  lines.push("", "Clients on this machine:", `  export MNEMOSYNE_URL=${r.url}`, `  export MNEMOSYNE_HOME=${r.home}`);
  return lines.join("\n");
}

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseInstallArgs(argv);
    if (opts.help) {
      console.log(INSTALL_USAGE);
      return 0;
    }
    const report = installInstance(opts);
    console.log(opts.json ? JSON.stringify(report, null, 2) : formatReport(report));
    return 0;
  } catch (err) {
    console.error(`[mnemosyne install] ${err.message}`);
    return err.usage || err.code === "BAD_LAYER_FILE" ? 2 : 1;
  }
}

export { LAYER_FILE, TOKEN_FILES };
