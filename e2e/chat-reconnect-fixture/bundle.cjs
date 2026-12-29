const path = require('path');
const { webpack } = require('next/dist/compiled/webpack/webpack');

const root = path.resolve(__dirname, '../..');
const adapters = path.join(__dirname, 'adapters.js');
const stubs = path.join(__dirname, 'stubs.js');

function bundle() {
  const files = new Map();
  const compiler = webpack({
    mode: 'development', devtool: false, target: 'web',
    entry: path.join(__dirname, 'entry.js'),
    output: { path: '/virtual-chat-reconnect', filename: 'bundle.js' },
    resolve: { alias: {
      '@/lib/agents/hermesRuntime$': adapters,
      '@/lib/cache/localStore$': adapters,
      '@/lib/cache/hermesCache$': adapters,
      '@/lib/cache/diagnostics$': adapters,
      './useHermesConnection$': adapters,
      './useHermesSessions$': adapters,
      '@/hooks/useHermesSessions$': adapters,
      './useHermesProfiles$': adapters,
      './useHermesModels$': adapters,
      './useNativeActivity$': adapters,
      'next/navigation$': stubs,
      '@/components/layout/Header$': stubs,
      '@/components/dingtalk/DingTalkClient$': stubs,
      './PromptDialogs$': stubs,
      './ModelSwitchDialog$': stubs,
      './Transcript$': path.join(__dirname, 'transcript.js'),
      './RecoveryPanel$': stubs,
      './WorkspacePanel$': stubs,
      '@': root,
    } },
    module: { rules: [{ test: /\.js$/, include: [path.join(root, 'components'), path.join(root, 'hooks'), path.join(root, 'lib'), __dirname], use: path.join(__dirname, 'loader.cjs') }] },
  });
  compiler.outputFileSystem = {
    join: path.join.bind(path),
    mkdir: (_dir, _options, callback) => (callback || _options)(null),
    mkdirp: (_dir, callback) => callback(null),
    stat: (_name, callback) => { const error = new Error('not found'); error.code = 'ENOENT'; callback(error); },
    writeFile: (name, data, callback) => { files.set(name, data); callback(null); },
  };
  return new Promise((resolve, reject) => compiler.run((error, stats) => {
    compiler.close(() => {});
    if (error || stats.hasErrors()) return reject(error || new Error(stats.toString({ all: false, errors: true, errorDetails: true })));
    resolve(files.get('/virtual-chat-reconnect/bundle.js'));
  }));
}

module.exports = { bundle };
if (require.main === module) bundle().then(code => console.log(`Browser fixture bundled in memory (${code.length} bytes)`)).catch(error => { console.error(error); process.exitCode = 1; });
