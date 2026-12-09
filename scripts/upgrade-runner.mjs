#!/usr/bin/env node
// Runs only after an operator installation or deployment command.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, lstatSync, chmodSync, rmSync, openSync, closeSync, statSync } from 'node:fs';

// Keep the command anchored to the operator checkout, never a prunable release.
function installCommand(projectRoot, log = 'inherit') {
  execFileSync(process.execPath, [join(projectRoot, 'scripts/install-command.mjs')], { cwd: projectRoot, env: process.env, stdio: ['ignore', log, log] });
}

const [command, ...args] = process.argv.slice(2);
const sleep = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
function write(path, value) { mkdirSync(dirname(path), { recursive: true }); const temporary = `${path}.${process.pid}.tmp`; writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 }); renameSync(temporary, path); }
function alive(pid) { try { process.kill(pid, 0); return Number.isInteger(pid) && pid > 1; } catch { return false; } }
function runtimeRoot(runtime) {
  const root = runtime?.releaseDirectory ?? runtime?.projectRoot;
  if (!root) throw new Error('The managed runtime record has no project root.');
  return resolve(root);
}
function gatewayRoot(gateway, runtime) {
  return resolve(gateway?.supervisorDirectory ?? gateway?.releaseDirectory ?? gateway?.projectRoot ?? runtimeRoot(runtime));
}

// Each prepared release is a full working copy of the project plus the node_modules its
// build installs, so an unpruned releases/ directory grows by roughly a gigabyte per
// deployment. Deployment logs accumulate the same way.
function retentionBound(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}
function readIfPresent(path) {
  try { return existsSync(path) ? read(path) : null; } catch { return null; }
}

/**
 * Keep the running release and the checkout executing the deployment.
 */
function protectedReleaseDirectories(state, extraIds = []) {
  const protectedPaths = new Set();
  const add = (value) => { if (typeof value === 'string' && value.trim()) protectedPaths.add(resolve(value)); };
  add(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  add(process.env.WORKLITE_RELEASE_ROOT);
  for (const id of extraIds) add(join(state, 'releases', id));
  const current = readIfPresent(join(state, 'current.json'));
  add(current?.releaseDirectory);
  add(current?.gateway?.releaseDirectory);
  add(current?.gateway?.supervisorDirectory);
  return protectedPaths;
}

function pruneReleases(state, extraIds = []) {
  const releasesDirectory = join(state, 'releases');
  if (!existsSync(releasesDirectory)) return;
  const keep = retentionBound('WORKLITE_RELEASE_RETENTION', 3);
  const protectedPaths = protectedReleaseDirectories(state, extraIds);
  const candidates = [];
  for (const entry of readdirSync(releasesDirectory)) {
    const path = join(releasesDirectory, entry);
    if (protectedPaths.has(resolve(path))) continue;
    let modifiedAt = 0;
    try { const info = statSync(path); if (!info.isDirectory()) continue; modifiedAt = info.mtimeMs; } catch { continue; }
    candidates.push({ path, modifiedAt });
  }
  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  for (const candidate of candidates.slice(keep)) {
    try { rmSync(candidate.path, { recursive: true, force: true }); } catch { /* a locked release is retried on the next deployment */ }
  }
}

function recordCutoff() {
  return Date.now() - retentionBound('WORKLITE_DEPLOYMENT_LOG_RETENTION_DAYS', 30) * 86_400_000;
}

function pruneDeploymentLogs(state) {
  const cutoff = recordCutoff();
  const deploymentsDirectory = join(state, 'deployments');
  if (existsSync(deploymentsDirectory)) for (const entry of readdirSync(deploymentsDirectory)) {
    if (!entry.endsWith('.log')) continue;
    const path = join(deploymentsDirectory, entry);
    try { if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true }); } catch { /* retried on the next deployment */ }
  }
}

/** Runtime state retention. */
function pruneRuntimeState(state, extraIds = []) {
  try { pruneReleases(state, extraIds); } catch { /* retention failure must not fail a deployment */ }
  try { pruneDeploymentLogs(state); } catch { /* retention failure must not fail a deployment */ }
}




async function withRouteTreeRestored(root, operation) {
  const routeTreePath = join(root, 'apps/web/src/routeTree.gen.ts');
  const routeTree = existsSync(routeTreePath)
    ? { content: readFileSync(routeTreePath), mode: lstatSync(routeTreePath).mode }
    : null;
  try {
    return await operation();
  } finally {
    if (routeTree) {
      writeFileSync(routeTreePath, routeTree.content);
      chmodSync(routeTreePath, routeTree.mode & 0o7777);
    }
  }
}

async function build(root, log) {
  await withRouteTreeRestored(root, async () => {
    for (const argv of [
      ['install', '--frozen-lockfile'],
      ['search:prepare'],
      ['--filter', '@worklite/cli', 'build'],
      ['--filter', '@worklite/gateway', 'build'],
      ['--filter', '@worklite/api', 'exec', 'nest', 'build', '--builder', 'webpack', '--webpackPath', 'webpack.config.js'],
      ['--filter', '@worklite/web', 'exec', 'vite', 'build'],
    ]) await new Promise((done, fail) => {
      process.stderr.write(`[WorkLite] pnpm ${argv.join(' ')}\n`);
      const child = spawn('pnpm', argv, { cwd: root, env: process.env, stdio: ['ignore', log, log] });
      child.once('error', fail); child.once('exit', (code) => code === 0 ? done() : fail(new Error('Project compilation failed; see the deployment log.')));
    });
  });
}

async function portsFree(ports) {
  for (const port of ports) await new Promise((done, fail) => {
    const server = createServer(); server.once('error', () => fail(new Error(`Port ${port} is occupied; its listener will not be stopped.`)));
    server.listen(port, '127.0.0.1', () => server.close(done));
  });
}

function listeners(port) {
  try {
    return [...new Set(execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean).map(Number))];
  } catch (error) {
    if (error?.status === 1) return [];
    throw error;
  }
}

function processGroup(pid) {
  return Number(execFileSync('ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' }).trim());
}

function processCwd(pid) {
  try {
    const line = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).split(/\r?\n/).find((entry) => entry.startsWith('n'));
    return line ? line.slice(1) : null;
  } catch {
    return null;
  }
}

function isWithin(parent, child) {
  if (!child) return false;
  const path = relative(resolve(parent), resolve(child));
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}


function groupAlive(pgid) {
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH'; }
}

async function freeTargetPorts(runtime) {
  const occupied = runtime.ports.filter((port) => listeners(port).length > 0);
  if (occupied.length) throw new Error(`Deployment ports ${occupied.join(', ')} are occupied by processes outside a managed deployment; stop them and retry.`);
  await portsFree(runtime.ports);
}

function readCurrentRuntime(currentPath, projectRoot, dataDirectory, stateDirectory, ports) {
  if (!existsSync(currentPath)) return null;
  const current = read(currentPath);
  if (current.projectRoot && resolve(current.projectRoot) !== projectRoot) throw new Error('The recorded managed baseline does not belong to this project profile.');
  if (current.dataDirectory && resolve(current.dataDirectory) !== dataDirectory) throw new Error('The recorded managed baseline does not belong to this deployment data directory.');
  if (current.stateDirectory && resolve(current.stateDirectory) !== stateDirectory) throw new Error('The recorded managed baseline does not belong to this runtime state directory.');
  if (current.ports && JSON.stringify(current.ports) !== JSON.stringify(ports)) throw new Error('The recorded managed baseline uses different deployment ports.');
  return { ...current, projectRoot, dataDirectory, stateDirectory, ports };
}

function assertCurrentOwnership(runtime) {
  const root = runtimeRoot(runtime);
  if (alive(runtime.pid)) {
    const command = execFileSync('ps', ['-p', String(runtime.pid), '-o', 'command='], { encoding: 'utf8' }).trim();
    if (!command.includes(join(root, 'scripts/managed-runtime.mjs')) || processGroup(runtime.pid) !== runtime.pid) {
      throw new Error('The recorded PID is not the owned managed runtime process group; deployment ports were left untouched.');
    }
  }

  const gateway = runtime.gateway;
  let gatewayGroup = runtime.pid;
  let gatewayDirectory = root;
  if (gateway) {
    gatewayDirectory = gatewayRoot(gateway, runtime);
    if (gateway.pid && alive(gateway.pid)) {
      const command = execFileSync('ps', ['-p', String(gateway.pid), '-o', 'command='], { encoding: 'utf8' }).trim();
      if (!command.includes(join(gatewayDirectory, 'scripts/managed-gateway.mjs')) || processGroup(gateway.pid) !== gateway.pid) {
        throw new Error('The recorded PID is not the owned managed Gateway supervisor; deployment ports were left untouched.');
      }
      gatewayGroup = gateway.pid;
    } else if (gateway.pid) {
      gatewayGroup = gateway.pid;
    } else {
      throw new Error('The recorded managed Gateway has no verifiable process identity; deployment ports were left untouched.');
    }
  }

  for (const [index, port] of runtime.ports.entries()) {
    const expectedGroup = index === 2 ? gatewayGroup : runtime.pid;
    const expectedRoot = index === 2 ? gatewayDirectory : root;
    for (const pid of listeners(port)) {
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim();
      // vite preview reports a relative command line, so its working directory identifies the release instead.
      const ownedPath = command.includes(expectedRoot) || isWithin(expectedRoot, processCwd(pid));
      if (!expectedGroup || processGroup(pid) !== expectedGroup || !ownedPath) {
        throw new Error(`Deployment port ${port} has a listener outside the recorded managed runtime; it was left untouched.`);
      }
    }
  }
}

function profileEnvironment(runtime, data, ports, preflight) {
  const environment = { ...process.env, API_HOST: '127.0.0.1', WEB_PORT: String(ports[0]), API_PORT: String(ports[1]), WORKLITE_GATEWAY_PORT: String(ports[2]),
    SQLITE_PATH: join(data, 'worklite.db'), WORKLITE_GATEWAY_DB_PATH: join(data, 'worklite-gateway.db'),
    WORKLITE_RELEASE_ROOT: runtimeRoot(runtime), WORKLITE_VERSION: runtime.version ?? '',
    WORKLITE_PREFLIGHT: preflight ? '1' : '0', WORKLITE_MANAGED_GATEWAY: '1' };
  if (runtime.releaseHash) environment.WORKLITE_RELEASE_HASH = runtime.releaseHash;
  else delete environment.WORKLITE_RELEASE_HASH;
  if (!runtime.version) delete environment.WORKLITE_VERSION;
  return environment;
}

function launch(runtime, data, ports, preflight, log) {
  const root = runtimeRoot(runtime);
  const child = spawn(process.execPath, [join(root, 'scripts/managed-runtime.mjs')], { cwd: root, env: profileEnvironment(runtime, data, ports, preflight), detached: true, stdio: ['ignore', log, log] });
  child.unref(); return child.pid;
}

function launchGateway(runtime, data, port, preflight, log, supervisorDirectory = runtimeRoot(runtime)) {
  const root = runtimeRoot(runtime);
  const environment = {
    ...process.env,
    WORKLITE_GATEWAY_PORT: String(port),
    WORKLITE_GATEWAY_DB_PATH: join(data, 'worklite-gateway.db'),
    WORKLITE_RELEASE_ROOT: root,
    WORKLITE_VERSION: runtime.version ?? '',
    WORKLITE_DATA_DIRECTORY: data,
    WORKLITE_PREFLIGHT: preflight ? '1' : '0',
  };
  if (runtime.releaseHash) environment.WORKLITE_RELEASE_HASH = runtime.releaseHash;
  else delete environment.WORKLITE_RELEASE_HASH;
  if (runtime.gatewayHash) environment.WORKLITE_GATEWAY_HASH = runtime.gatewayHash;
  else delete environment.WORKLITE_GATEWAY_HASH;
  if (!runtime.version) delete environment.WORKLITE_VERSION;
  const child = spawn(process.execPath, [join(supervisorDirectory, 'scripts/managed-gateway.mjs')], {
    cwd: supervisorDirectory,
    env: environment,
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return { pid: child.pid, port, gatewayHash: runtime.gatewayHash ?? null, releaseHash: runtime.releaseHash, version: runtime.version, supervisorDirectory,
    ...(runtime.releaseDirectory ? { releaseDirectory: runtime.releaseDirectory } : {}) };
}

async function gatewayReady(gateway) {
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    if (!alive(gateway.pid)) throw new Error('The managed Gateway exited before readiness.');
    try {
      const root = await fetch(`http://127.0.0.1:${gateway.port}/`, { signal: AbortSignal.timeout(1000) });
      const runtime = await fetch(`http://127.0.0.1:${gateway.port}/worklite/runtime`, { signal: AbortSignal.timeout(1000) });
      if (root.ok && runtime.ok) {
        const identity = await runtime.json();
        if (identity.gatewayHash === gateway.gatewayHash && identity.wrapperPid === gateway.pid) {
          const owners = listeners(gateway.port);
          if (owners.length > 0 && owners.every((pid) => processGroup(pid) === gateway.pid)) return;
        }
      }
    } catch { /* The candidate Gateway is still starting. */ }
    await sleep(250);
  }
  throw new Error(`Gateway readiness timed out on port ${gateway.port}.`);
}

async function ready(pid, ports, hash, gateway) {
  // A one-time database VACUUM can keep a large deployment busy for minutes; an
  // exited runtime still fails immediately below.
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    if (!alive(pid)) throw new Error('The managed runtime exited before readiness.');
    try {
      const responses = await Promise.all([fetch(`http://127.0.0.1:${ports[0]}/`, { signal: AbortSignal.timeout(1000) }), fetch(`http://127.0.0.1:${ports[1]}/api/upgrades/runtime`, { signal: AbortSignal.timeout(1000) }), fetch(`http://127.0.0.1:${ports[2]}/worklite/runtime`, { signal: AbortSignal.timeout(1000) })]);
      if (responses.every((response) => response.ok)) {
        const runtime = await responses[1].json();
        const gatewayRuntime = await responses[2].json();
        if ((runtime.releaseHash === hash || runtime.version === hash) && runtime.wrapperPid === pid && gatewayRuntime.gatewayHash === gateway.gatewayHash && gatewayRuntime.wrapperPid === gateway.pid) {
          const listenersOwned = ports.slice(0, 2).every((port) => {
            const listeners = execFileSync('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split(/\s+/).filter(Boolean);
            return listeners.length > 0 && listeners.every((listener) => Number(execFileSync('ps', ['-p', listener, '-o', 'pgid='], { encoding: 'utf8' }).trim()) === pid);
          });
          const gatewayListeners = listeners(ports[2]);
          if (listenersOwned && gatewayListeners.length > 0 && gatewayListeners.every((listener) => processGroup(listener) === gateway.pid)) return;
        }
      }
    } catch { /* The candidate is still starting. */ }
    await sleep(250);
  }
  throw new Error('Runtime readiness timed out.');
}


async function stopGateway(gateway) {
  if (!gateway) return;
  const root = gatewayRoot(gateway, gateway);
  if (!gateway.pid || !alive(gateway.pid)) {
    const ownerGroup = gateway.pid;
    const owners = listeners(gateway.port);
    if (owners.length > 0) {
      for (const pid of owners) {
        const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
        if (!ownerGroup || processGroup(pid) !== ownerGroup || !command.includes('apps/gateway/src/start-server.ts') || !command.includes(root)) {
          throw new Error(`Gateway port ${gateway.port} has an unowned listener; it was left untouched.`);
        }
      }
      try { process.kill(-ownerGroup, 'SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && listeners(gateway.port).length > 0) await sleep(50);
    }
    await portsFree([gateway.port]);
    return;
  }
  const processCommand = execFileSync('ps', ['-p', String(gateway.pid), '-o', 'command='], { encoding: 'utf8' });
  if (!processCommand.includes(join(gateway.supervisorDirectory ?? root, 'scripts/managed-gateway.mjs')) || processGroup(gateway.pid) !== gateway.pid) {
    throw new Error('The recorded PID is not the owned managed Gateway supervisor; refusing to stop it.');
  }
  for (const pid of listeners(gateway.port)) {
    if (processGroup(pid) !== gateway.pid) throw new Error(`Gateway port ${gateway.port} has a listener outside the managed Gateway process group; it was left untouched.`);
  }
  process.kill(gateway.pid, 'SIGTERM');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && (groupAlive(gateway.pid) || listeners(gateway.port).length > 0)) await sleep(100);
  if (groupAlive(gateway.pid)) {
    try { process.kill(-gateway.pid, 'SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
  }
  const killDeadline = Date.now() + 5_000;
  while (Date.now() < killDeadline && (groupAlive(gateway.pid) || listeners(gateway.port).length > 0)) await sleep(100);
  await portsFree([gateway.port]);
}

async function stopRuntime(runtime) {
  if (!alive(runtime.pid)) return;
  const root = runtimeRoot(runtime);
  const processCommand = execFileSync('ps', ['-p', String(runtime.pid), '-o', 'command='], { encoding: 'utf8' });
  if (!processCommand.includes(join(root, 'scripts/managed-runtime.mjs')) || processGroup(runtime.pid) !== runtime.pid) {
    throw new Error('The recorded PID is not the owned managed runtime process group; refusing to stop it.');
  }
  const runtimePorts = runtime.ports.slice(0, 2);
  for (const port of runtimePorts) {
    for (const pid of listeners(port)) {
      if (processGroup(pid) !== runtime.pid) throw new Error(`Port ${port} has a listener outside the managed runtime process group; it was left untouched.`);
    }
  }
  process.kill(runtime.pid, 'SIGTERM');
  const deadline = Date.now() + 16_000;
  while (Date.now() < deadline && groupAlive(runtime.pid)) await sleep(100);
  if (groupAlive(runtime.pid)) {
    try { process.kill(-runtime.pid, 'SIGKILL'); }
    catch (error) { if (error?.code !== 'ESRCH') throw error; }
  }
  const stopped = Date.now() + 5_000;
  while (Date.now() < stopped && runtimePorts.some((port) => listeners(port).length > 0)) await sleep(50);
  await portsFree(runtimePorts);
}


async function install(profile) {
  if (profile !== 'deployment') throw new Error('Select deployment explicitly.');
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDirectory = join(projectRoot, '.data', 'deployment');
  const stateDirectory = join(dataDirectory, 'runtime');
  const currentPath = join(stateDirectory, 'current.json');
  if (existsSync(currentPath)) throw new Error('A managed baseline already exists; run pnpm deploy:local.');
  const runtime = { projectRoot, dataDirectory, stateDirectory, version: read(join(projectRoot, 'apps/web/package.json')).version, ports: [23390, 23391, 23392], gatewayHash: null };
  const logDirectory = join(stateDirectory, 'deployments');
  mkdirSync(logDirectory, { recursive: true });
  const logPath = join(logDirectory, `${randomUUID()}.log`);
  const log = openSync(logPath, 'a', 0o600);
  process.stderr.write(`[WorkLite] Deployment log: ${logPath}\n`);
  try {
    await build(projectRoot, log);
    await freeTargetPorts(runtime);
    runtime.gateway = launchGateway(runtime, dataDirectory, runtime.ports[2], false, log);
    try {
      process.stderr.write('[WorkLite] Waiting for Gateway readiness...\n');
      await gatewayReady(runtime.gateway);
      runtime.pid = launch(runtime, dataDirectory, runtime.ports, false, log);
      process.stderr.write('[WorkLite] Waiting for API/Web readiness...\n');
      await ready(runtime.pid, runtime.ports, runtime.version, runtime.gateway);
      write(currentPath, runtime);
    } catch (error) {
      if (runtime.pid) await stopRuntime(runtime);
      await stopGateway(runtime.gateway);
      throw error;
    }
    installCommand(projectRoot, log);
    process.stdout.write(`Managed WorkLite deployment started on port ${runtime.ports[0]} at version ${runtime.version}.\n`);
  } finally { closeSync(log); pruneRuntimeState(stateDirectory); }
}

function verifiedOrphanGroups(runtime) {
  const groups = new Set();
  const root = runtimeRoot(runtime);
  for (const port of runtime.ports.slice(0, 2)) {
    for (const pid of listeners(port)) {
      const pgid = processGroup(pid);
      let command = '';
      try { command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).trim(); }
      catch { throw new Error(`Deployment port ${port} changed ownership during runtime recovery.`); }
      if (pgid !== runtime.pid || !command.includes(root)) throw new Error(`Deployment port ${port} is occupied by a process outside the recorded managed project; it was left untouched.`);
      groups.add(pgid);
    }
  }
  return [...groups];
}

async function stopOrphanGroups(runtime, groups) {
  for (const pgid of groups) {
    try { process.kill(-pgid, 'SIGKILL'); }
    catch (error) { if (error?.code !== 'ESRCH') throw error; }
    const targetPorts = runtime.ports.slice(0, 2);
    const groupHasTargetListener = () => targetPorts.some((port) => listeners(port).some((pid) => {
      try { return processGroup(pid) === pgid; } catch { return false; }
    }));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && groupHasTargetListener()) await sleep(50);
    if (groupHasTargetListener()) throw new Error('A verified orphan listener did not stop after interruption.');
  }
}

function describeError(error) {
  const details = [];
  const seen = new Set();
  let current = error;
  while (current instanceof Error && details.length < 4 && !seen.has(current)) {
    seen.add(current);
    const code = typeof current.code === 'string' ? ` [${current.code}]` : '';
    details.push(`${current.message}${code}`);
    current = current.cause;
  }
  return details.join(' <- ') || String(error);
}


async function deploy(profile) {
  if (profile !== 'deployment') throw new Error('Select deployment explicitly.');
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDirectory = join(projectRoot, '.data', 'deployment');
  const stateDirectory = join(dataDirectory, 'runtime');
  const currentPath = join(stateDirectory, 'current.json');
  const expectedPorts = [23390, 23391, 23392];
  const current = readCurrentRuntime(currentPath, projectRoot, dataDirectory, stateDirectory, expectedPorts);
  if (!current) return install(profile);

  const runtime = { projectRoot, dataDirectory, stateDirectory, version: read(join(projectRoot, 'apps/web/package.json')).version, ports: expectedPorts, gatewayHash: null };
  const logDirectory = join(stateDirectory, 'deployments');
  mkdirSync(logDirectory, { recursive: true });
  const logPath = join(logDirectory, `${randomUUID()}.log`);
  const log = openSync(logPath, 'a', 0o600);
  process.stderr.write(`[WorkLite] Deployment log: ${logPath}\n`);
  let committed = false;
  try {
    await build(projectRoot, log);

    // Verify every existing owner before stopping any service, so a foreign listener
    // can never cause a partial stop of the recorded deployment.
    process.stderr.write('[WorkLite] Restarting managed services...\n');
    assertCurrentOwnership(current);
    if (current.gateway) await stopGateway(current.gateway);
    if (alive(current.pid)) await stopRuntime(current);
    else await stopOrphanGroups(current, verifiedOrphanGroups(current));
    await portsFree(expectedPorts);

    runtime.gateway = launchGateway(runtime, dataDirectory, runtime.ports[2], false, log);
    process.stderr.write('[WorkLite] Waiting for Gateway readiness...\n');
    await gatewayReady(runtime.gateway);
    runtime.pid = launch(runtime, dataDirectory, runtime.ports, false, log);
    process.stderr.write('[WorkLite] Waiting for API/Web readiness...\n');
    await ready(runtime.pid, runtime.ports, runtime.version, runtime.gateway);

    // current.json describes the last deployment that reached readiness.
    write(currentPath, runtime);
    committed = true;
  } catch (error) {
    const cleanupErrors = [];
    if (!committed && runtime.pid) {
      try {
        if (alive(runtime.pid)) await stopRuntime(runtime);
        else await stopOrphanGroups(runtime, verifiedOrphanGroups(runtime));
      } catch (cleanupError) { cleanupErrors.push(describeError(cleanupError)); }
    }
    if (!committed && runtime.gateway) {
      try { await stopGateway(runtime.gateway); }
      catch (cleanupError) { cleanupErrors.push(describeError(cleanupError)); }
    }
    if (cleanupErrors.length) throw new Error(`${describeError(error)} Candidate cleanup also failed: ${cleanupErrors.join('; ')}.`, { cause: error });
    throw error;
  } finally {
    closeSync(log);
    // Retention runs on every deployment attempt, not only the ones that reach readiness:
    // a failed attempt leaves a release directory and a deployment log of its own behind.
    pruneRuntimeState(stateDirectory);
  }
  installCommand(projectRoot);
  process.stdout.write(`Managed WorkLite deployment completed on port ${runtime.ports[0]} at version ${runtime.version}.\n`);
}

// Over SSH this process lives in the Background launchd session and everything it spawns
// loses screen-capture access. When WorkLite.app is installed, hand start/restart to it.
function delegateToDesktopApp(restart) {
  if (process.platform !== 'darwin' || !process.env.HOME) return false;
  const app = join(process.env.HOME, 'Applications/WorkLite.app');
  if (!existsSync(app)) return false;
  if (execFileSync('launchctl', ['managername'], { encoding: 'utf8' }).trim() === 'Aqua') return false;
  execFileSync(join(dirname(fileURLToPath(import.meta.url)), 'worklite-start.sh'), [restart ? 'restart' : 'start'], { stdio: 'inherit' });
  process.stdout.write('WorkLite is starting through WorkLite.app in the desktop session.\n');
  return true;
}

async function startDeployment(restart = false) {
  if (delegateToDesktopApp(restart)) return;
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const dataDirectory = join(projectRoot, '.data', 'deployment');
  const stateDirectory = join(dataDirectory, 'runtime');
  const currentPath = join(stateDirectory, 'current.json');
  const ports = [23390, 23391, 23392];
  const current = readCurrentRuntime(currentPath, projectRoot, dataDirectory, stateDirectory, ports);
  if (!current) throw new Error('No deployment found. Run pnpm deploy:local in the project first.');

  const occupied = ports.map((port) => listeners(port));
  if (occupied.some((owners) => owners.length)) {
    assertCurrentOwnership(current);
    if (!restart && occupied.every((owners) => owners.length) && alive(current.pid) && current.gateway && alive(current.gateway.pid)) {
      process.stdout.write(`WorkLite is already running at\nhttp://127.0.0.1:${ports[0]}/\n`);
      return;
    }
    if (current.gateway) await stopGateway(current.gateway);
    if (alive(current.pid)) await stopRuntime(current);
    else await stopOrphanGroups(current, verifiedOrphanGroups(current));
  }
  // After a reboot the saved PIDs may have been reused by unrelated processes.
  // When the ports are free, do not inspect or signal those stale PIDs.
  await portsFree(ports);
  const runtime = { ...current };
  delete runtime.pid;
  delete runtime.gateway;
  const logDirectory = join(stateDirectory, 'deployments');
  mkdirSync(logDirectory, { recursive: true });
  const logPath = join(logDirectory, `${randomUUID()}.log`);
  const log = openSync(logPath, 'a', 0o600);
  try {
    runtime.gateway = launchGateway(runtime, dataDirectory, ports[2], false, log);
    await gatewayReady(runtime.gateway);
    runtime.pid = launch(runtime, dataDirectory, ports, false, log);
    await ready(runtime.pid, ports, runtime.releaseHash ?? runtime.version, runtime.gateway);
    write(currentPath, runtime);
  } catch (error) {
    const cleanupErrors = [];
    if (runtime.pid) {
      try {
        if (alive(runtime.pid)) await stopRuntime(runtime);
        else await stopOrphanGroups(runtime, verifiedOrphanGroups(runtime));
      } catch (cleanupError) { cleanupErrors.push(describeError(cleanupError)); }
    }
    if (runtime.gateway) {
      try { await stopGateway(runtime.gateway); }
      catch (cleanupError) { cleanupErrors.push(describeError(cleanupError)); }
    }
    throw new Error(`${describeError(error)} See ${logPath}.${cleanupErrors.length ? ` Cleanup failed: ${cleanupErrors.join('; ')}.` : ''}`, { cause: error });
  } finally { closeSync(log); }
  process.stdout.write(`WorkLite started (version ${runtime.version}) at\nhttp://127.0.0.1:${ports[0]}/\n`);
}

if (command === 'install') await install(args[0]);
else if (command === 'deploy') await deploy(args[0]);
else if (command === 'start') await startDeployment(false);
else if (command === 'restart') await startDeployment(true);
else throw new Error('Usage: upgrade-runner.mjs deploy <deployment> | install <deployment>');
