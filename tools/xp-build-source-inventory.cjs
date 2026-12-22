'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const markers = new Map([
  ['formula.xp', 'normalizations'], ['rule.agr', 'aggregations'],
  ['rule.en', 'enrichments'], ['rule.co', 'correlations']
]);
const graphTypes = new Map([
  ['.xp', 'normalizations'], ['.en', 'enrichments'], ['.agr', 'aggregations'],
  ['.co', 'correlations'], ['.flt', 'macros']
]);
const FRONTIER_DEPTH = 3;
const MAX_PLAN_DIRECTORIES = 768;
const pathIdentity = file => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const signature = stat => `${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}|${stat.dev}|${stat.ino}`;

function inventory(data) {
  const snapshot = {
    normalizations: [], aggregations: [], enrichments: [], correlations: new Map(),
    tables: [], macros: [], tableDependencies: [], tableLinks: []
  };
  const { includeRules, correlationRoots, abort } = data;
  const cancelled = new Int32Array(abort);
  const buffer = Buffer.allocUnsafe(256 * 1024);


  function checkCancelled() {
    if (Atomics.load(cancelled, 0)) throw new Error('SDK verification cancelled');
  }

  function inScope(directory) {
    return correlationRoots === undefined || correlationRoots.some(root => {
      const relative = path.relative(root, directory);
      return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
  }

  function readSource(file) {
    checkCancelled();
    // The directory entry can have changed since discovery. O_NONBLOCK prevents
    // opening a replacement FIFO from trapping a thread on platforms with FIFOs.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    let observed, digest;
    try {
      observed = fs.fstatSync(fd);
      if (!observed.isFile()) throw new Error('Build input is not a regular file: ' + file);
      const hash = crypto.createHash('sha256');
      let remaining = observed.size;
      do {
        checkCancelled();
        const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, remaining + 1), null);
        if (read > remaining || (!read && remaining)) throw new Error('Build input changed while being read: ' + file);
        hash.update(buffer.subarray(0, read));
        remaining -= read;
      } while (remaining);
      digest = hash.digest('hex');
    } finally {
      fs.closeSync(fd);
    }
    // Verify the identity of the logical path, not just the opened handle.
    const current = fs.statSync(file);
    if (observed.size !== current.size || observed.mtimeMs !== current.mtimeMs || observed.ctimeMs !== current.ctimeMs ||
        observed.dev !== current.dev || observed.ino !== current.ino) throw new Error('Build input changed while being read: ' + file);
    checkCancelled();
    return [pathIdentity(file), observed.size, observed.mtimeMs, observed.ctimeMs, observed.dev, observed.ino, digest];
  }

  function walkDirectory(node) {
    const { directory, physical, tableDependencies } = node;
    const prefix = directory.endsWith(path.sep) ? directory : directory + path.sep;
    checkCancelled();
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    const tables = [];
    let ownerTypes, sources, linkedFiles, correlationInScope;
    const record = name => {
      const lower = name.toLowerCase();
      if (includeRules) {
        const dot = lower.lastIndexOf('.');
        const type = dot > 0 ? graphTypes.get(lower.slice(dot)) : undefined;
        if (type && (type !== 'correlations' || (correlationInScope ??= inScope(pathIdentity(directory))))) {
          (sources ??= new Map()).set(name, type);
          if (markers.get(lower) === type) (ownerTypes ??= new Set()).add(type);
        }
      }
      if (lower.endsWith('.tl')) tables.push(name);
    };
    const children = [];
    for (const entry of entries) {
      checkCancelled();
      if (entry.isFile()) {
        record(entry.name);
      } else if (entry.isDirectory()) {
        const logicalPath = prefix + entry.name;
        const physicalPath = physical === directory ? logicalPath : path.join(physical, entry.name);
        children.push({ directory: logicalPath, physical: physicalPath, parent: node });
      } else if (entry.isSymbolicLink()) {
        const logicalPath = prefix + entry.name;
        const link = fs.lstatSync(logicalPath);
        const target = fs.realpathSync.native(logicalPath);
        const targetInfo = fs.statSync(logicalPath);
        const identity = pathIdentity(target);
        snapshot.tableLinks.push(`link|${pathIdentity(logicalPath)}|${identity}|${signature(link)}`);
        if (targetInfo.isDirectory()) {
          let ancestor = node;
          while (ancestor && pathIdentity(ancestor.physical) !== identity) ancestor = ancestor.parent;
          if (ancestor) throw new Error('Directory cycle at ' + logicalPath);
          children.push({ directory: logicalPath, physical: target, parent: node });
        } else if (targetInfo.isFile()) {
          (linkedFiles ??= new Set()).add(entry.name);
          record(entry.name);
        }
      }
    }
    // Other graph kinds, tables and link topology always use the full inventory.
    // A conventional rule marker still includes all its direct sibling files.
    if (sources || tables.length || tableDependencies) {
      const siblings = ownerTypes || tableDependencies || tables.length
        ? entries.filter(entry => entry.isFile() || linkedFiles?.has(entry.name)).map(entry => entry.name)
        : [];
      const dependencies = tableDependencies ? siblings : tables.length ? siblings.filter(name => /^metainfo\.ya?ml$/i.test(name)) : [];
      const graphFiles = ownerTypes ? siblings : sources ? [...sources.keys()] : [];
      const inputs = new Set([...tables, ...dependencies, ...graphFiles]);
      const lines = new Map();
      for (const name of inputs) lines.set(name, readSource(prefix + name));
      for (const type of new Set(sources?.values())) {
        const keys = (ownerTypes?.has(type) ? siblings : graphFiles.filter(name => sources.get(name) === type)).map(name => lines.get(name));
        if (type === 'correlations') {
          const key = pathIdentity(directory);
          if (snapshot.correlations.has(key)) throw new Error('Ambiguous correlation directory identity: ' + directory);
          snapshot.correlations.set(key, keys);
        } else for (const key of keys) snapshot[type].push(key);
      }
      for (const name of tables) snapshot.tables.push(lines.get(name));
      for (const name of dependencies) snapshot.tableDependencies.push(lines.get(name));
    }
    for (const child of children) child.tableDependencies = !!tableDependencies ||
      (tables.length > 0 && path.basename(child.directory).toLowerCase() === 'i18n');
    return children;
  }

  function plan(root, parallelism) {
    checkCancelled();
    const directory = path.resolve(root);
    const physical = fs.realpathSync.native(directory);
    const rootIdentity = pathIdentity(physical);
    if (rootIdentity !== pathIdentity(directory)) snapshot.tableLinks.push(`root|${pathIdentity(directory)}|${rootIdentity}`);
    const pending = [{ directory, physical }];
    if (parallelism === 1) { scan(pending); return []; }
    // Breadth alone is a poor size estimate: one large package can sit next to
    // many small ones. Open the first levels before handing out disjoint tasks.
    // Continue through a narrow frontier, with a bound on serial exploration.
    let next = 0;
    let depth = 0;
    let nextLevel = 1;
    while (next < pending.length && next < MAX_PLAN_DIRECTORIES &&
        (depth < FRONTIER_DEPTH || pending.length - next < parallelism * 4)) {
      for (const child of walkDirectory(pending[next++])) pending.push(child);
      if (next === nextLevel) {
        depth++;
        nextLevel = pending.length;
      }
    }
    return pending.slice(next);
  }

  function scan(pending) {
    while (pending.length) for (const child of walkDirectory(pending.pop())) pending.push(child);
  }

  let pending;
  if (data.root !== undefined) pending = plan(data.root, data.parallelism);
  else scan(data.directories);
  checkCancelled();
  return { snapshot, pending };
}

if (workerData.resident) {
  parentPort.on('message', data => {
    try { parentPort.postMessage({ result: inventory(data) }); }
    catch (error) { parentPort.postMessage({ error }); }
  });
} else {
  parentPort.postMessage(inventory(workerData));
}
