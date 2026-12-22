const { build, context } = require('esbuild');
const { clean } = require('esbuild-plugin-clean');

const baseConfig = {
  bundle: true,
  minify: process.env.NODE_ENV === 'production',
  sourcemap: process.env.NODE_ENV !== 'production'
};

const clientOutDirectoryPath = './client/out';
const clientConfig = {
  ...baseConfig,
  platform: 'node',
  target: 'node18',
  mainFields: ['module', 'main'],
  format: 'cjs',
  entryPoints: ['./client/src/extension.ts'],
  outfile: `${clientOutDirectoryPath}/extension.js`,
  external: ['vscode'],
  plugins: [
    clean({
      patterns: [clientOutDirectoryPath]
    })
  ]
};

const uiConfig = {
  ...baseConfig,
  target: 'es2020',
  format: 'esm',
  entryPoints: ['./client/src/uiToolkit/ui.ts'],
  outfile: './client/out/ui.js'
};

const serverConfig = {
  ...baseConfig,
  platform: 'node',
  mainFields: ['module', 'main'],
  format: 'cjs',
  entryPoints: ['./server/src/server.ts'],
  outfile: './server/out/server.js',
  external: ['vscode']
};

const testTablesConfig = {
  ...baseConfig,
  target: 'es2020', format: 'iife', globalName: 'XpIntegrationTestTables',
  entryPoints: ['./client/src/views/testTables/integrationTestTables.ts'],
  outfile: './client/out/test-tables-integration.js'
};

(async () => {
  const args = process.argv.slice(2);
  console.log(process.argv);
  try {
    if (args.includes('--watch')) {
      console.log('\x1b[33m[watch] \x1b[37mbuild \x1b[32mstarted\x1b[0m');
      // Clean shared client/out only on startup, before the UI watcher can emit ui.js.
      let firstClientBuild = true;
      let resolveFirstClientBuild;
      let rejectFirstClientBuild;
      const firstClientBuildFinished = new Promise((resolve, reject) => {
        resolveFirstClientBuild = resolve;
        rejectFirstClientBuild = reject;
      });
      const client = await context({
        ...clientConfig,
        plugins: [{
          name: 'watch-clean-once',
          setup(buildApi) {
            clean({ patterns: [clientOutDirectoryPath] }).setup({
              ...buildApi,
              onStart(callback) {
                buildApi.onStart(() => firstClientBuild ? callback() : undefined);
              }
            });
            buildApi.onEnd((result) => {
              if (!firstClientBuild) return;
              firstClientBuild = false;
              if (result.errors.length) rejectFirstClientBuild(new Error('Initial client watch build failed'));
              else resolveFirstClientBuild();
            });
          }
        }]
      });
      await client.watch();
      await firstClientBuildFinished;
      const ui = await context(uiConfig);
      const server = await context(serverConfig);
      const testTables = await context(testTablesConfig);
      await Promise.all([ui.watch(), server.watch(), testTables.watch()]);
      const stop = async () => {
        await Promise.all([client.dispose(), ui.dispose(), server.dispose(), testTables.dispose()]);
        process.exit(0);
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      console.log(
        '\x1b[33m[watch] \x1b[34mclient\x1b[37m, \x1b[35mui-toolkit\x1b[37m, \x1b[36mserver \x1b[37mbuild \x1b[32mfinished\x1b[0m\n'
      );
    } else {
      await build(clientConfig);
      console.log('\x1b[32m✓ \x1b[34mclient \x1b[37mbuild \x1b[32mcomplete\x1b[0m');
      await build(uiConfig);
      await build(testTablesConfig);
      console.log('\x1b[32m✓ \x1b[35mui-toolkit \x1b[37mbuild \x1b[32mcomplete\x1b[0m');
      await build(serverConfig);
      console.log('\x1b[32m✓ \x1b[36mserver \x1b[37mbuild \x1b[32mcomplete\x1b[0m');
    }
  } catch (err) {
    process.stderr.write(String(err.stack ?? err));
    process.exit(1);
  }
})();
