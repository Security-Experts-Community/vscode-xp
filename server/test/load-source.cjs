const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');

const cache = new Map();

// Keep JavaScript output in memory so these tests can run before compilation.
function loadSource(filename) {
  if (cache.has(filename)) return cache.get(filename).exports;
  const sourceModule = new Module(filename, module);
  cache.set(filename, sourceModule);
  const nativeRequire = Module.createRequire(filename);
  sourceModule.require = (request) => request.startsWith('.')
    ? loadSource(path.resolve(path.dirname(filename), `${request}.ts`))
    : nativeRequire(request);
  const source = fs.readFileSync(filename, 'utf8');
  sourceModule._compile(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2019 }
  }).outputText, filename);
  return sourceModule.exports;
}

if (require.main === module) {
  loadSource(path.resolve(__dirname, '../src/server.ts'));
}

module.exports = { loadSource };
