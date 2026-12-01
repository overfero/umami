// Offline staging after fetching the locked playwright-core and its pinned headless shell.
// Never stage a checkout, host /usr, home, environment files, or a general browser cache.
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RUNTIME_MARKER,
  assertBubblewrapHost,
} from '../../../src/lib/analyst-verifier/bubblewrap.mjs';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const host = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

// Classic BPF (native Linux x86-64 only): prevent host-global socket families (notably vsock),
// alternative ABIs, and io_uring which could otherwise submit socket requests outside seccomp.
function socketFilter() {
  const instructions = [
    [0x20, 0, 0, 4], // seccomp_data.arch
    [0x15, 1, 0, 0xc000003e], // AUDIT_ARCH_X86_64
    [0x06, 0, 0, 0x80000000], // KILL_PROCESS
    [0x20, 0, 0, 0], // seccomp_data.nr
    [0x35, 0, 1, 0x40000000], // reject x32
    [0x06, 0, 0, 0x00050001], // ERRNO | EPERM
    // No host session keyring, kernel instrumentation, or io_uring socket submission.
    ...[248, 249, 250, 298, 321, 425, 426, 427].flatMap(nr => [
      [0x15, 0, 1, nr],
      [0x06, 0, 0, 0x00050001],
    ]),
    [0x15, 0, 5, 41], // socket
    [0x20, 0, 0, 16], // args[0], low 32 bits
    [0x15, 3, 0, 1], // AF_UNIX (only private namespace/filesystem)
    [0x15, 2, 0, 2], // AF_INET
    [0x15, 1, 0, 10], // AF_INET6
    [0x06, 0, 0, 0x00050001],
    [0x06, 0, 0, 0x7fff0000], // ALLOW
  ];
  const bytes = Buffer.alloc(instructions.length * 8);
  for (const [index, [code, yes, no, argument]] of instructions.entries()) {
    bytes.writeUInt16LE(code, index * 8);
    bytes[index * 8 + 2] = yes;
    bytes[index * 8 + 3] = no;
    bytes.writeUInt32LE(argument, index * 8 + 4);
  }
  return bytes;
}

function copy(source, dest, recursive = false) {
  const stat = lstatSync(source);
  if (stat.isDirectory() && recursive) {
    mkdirSync(dest, { recursive: true, mode: 0o755 });
    for (const name of readdirSync(source)) copy(join(source, name), join(dest, name), true);
  } else if (stat.isFile()) {
    mkdirSync(dirname(dest), { recursive: true, mode: 0o755 });
    copyFileSync(source, dest);
    chmodSync(dest, stat.mode & 0o111 ? 0o755 : 0o644);
  } else throw new Error('Non-regular runtime input refused');
}

function libraryPaths(file, libraryRoot) {
  const env = libraryRoot ? { ...host, LD_LIBRARY_PATH: libraryRoot } : host;
  const output = spawnSync('/usr/bin/ldd', [file], { env, encoding: 'utf8', timeout: 5000 });
  if (output.status !== 0 || output.stdout.includes('not found'))
    throw new Error(`Missing ELF dependencies for ${basename(file)}`);
  return output.stdout.split('\n').flatMap(line => {
    const name = /^\s*(?:\S+\s+=>\s+)?(\/\S+)\s/.exec(line)?.[1];
    if (!name) return [];
    if (
      !/^\/(?:usr\/)?lib(?:64)?\//.test(name) &&
      !(libraryRoot && realpathSync(name).startsWith(`${libraryRoot}/`))
    )
      throw new Error('Non-system ELF dependency refused');
    return [name];
  });
}

function readMetadata(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Invalid staging metadata: ${basename(path)}`);
  }
}

function bundleDirectory(path) {
  if (
    !isAbsolute(path) ||
    realpathSync(path) !== path ||
    !lstatSync(path).isDirectory() ||
    /[:\r\n]/.test(path)
  )
    throw new Error('Use a canonical absolute bundle directory');
  return path;
}

function stage(target, browsers, backend, bundle) {
  if (backend === 'bubblewrap') assertBubblewrapHost();
  else if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid())
    throw new Error('Landlock staging requires an unprivileged Linux x86-64 account');
  if (
    (backend === 'bubblewrap' && typeof process.execve !== 'function') ||
    !isAbsolute(target) ||
    !isAbsolute(browsers) ||
    realpathSync(dirname(target)) !== dirname(target)
  )
    throw new Error('Use a compatible Node and absolute canonical runtime paths');
  // This tool only consumes trusted pinned downloads. Never run ldd on untrusted inputs.
  const pw = realpathSync(join(checkout, 'deploy/analyst-verifier/node_modules/playwright-core'));
  const version = readMetadata(join(pw, 'package.json')).version;
  const locked = readMetadata(join(checkout, 'deploy/analyst-verifier/package-lock.json'));
  if (version !== locked.packages['node_modules/playwright-core'].version)
    throw new Error('Install pinned verifier Playwright');
  const revision = readMetadata(join(pw, 'browsers.json')).browsers.find(
    b => b.name === 'chromium-headless-shell',
  ).revision;
  if (typeof revision !== 'string' || !/^\d+$/.test(revision))
    throw new Error('Browser revision refused');
  if (
    backend !== 'bubblewrap' &&
    !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(target)
  )
    throw new Error(
      'Landlock stage requires a canonical path without spaces or XML metacharacters',
    );
  const browser = `chromium_headless_shell-${revision}`;
  const browserTree = join(browsers, browser);
  const shell = 'chrome-headless-shell-linux64';
  lstatSync(join(browserTree, 'INSTALLATION_COMPLETE'));
  const scratch = mkdtempSync(join(dirname(target), '.verifier-stage-'));
  try {
    const root = join(scratch, 'root');
    const node = realpathSync(process.execPath);
    copy(node, join(root, 'bin/node'));
    copy(pw, join(root, 'node_modules/playwright-core'), true);
    copy(join(browserTree, shell), join(root, 'browsers', browser, shell), true);
    const extras = ['libfontconfig.so.1', 'libnssckbi.so', 'libsoftokn3.so', 'libfreeblpriv3.so'];
    const extraPaths = extras.map(name => join(bundle?.libs ?? '/usr/lib/x86_64-linux-gnu', name));
    const browserBin = join(browserTree, shell, 'chrome-headless-shell');
    if (!(lstatSync(browserBin).mode & 0o111)) throw new Error('Headless Shell is not executable');
    const browserLibs = readdirSync(join(browserTree, shell)).filter(name =>
      /\.so(?:\.\d+)?$/.test(name),
    );
    const libs = new Set([
      '/lib64/ld-linux-x86-64.so.2',
      ...extraPaths,
      ...[
        node,
        browserBin,
        ...extraPaths,
        ...browserLibs.map(name => join(browserTree, shell, name)),
      ].flatMap(file => libraryPaths(file, bundle?.libs)),
    ]);
    const names = new Map();
    for (const lib of libs) {
      const real = realpathSync(lib);
      if (bundle && !real.startsWith(`${bundle.libs}/`) && !/^\/(?:usr\/)?lib(?:64)?\//.test(real))
        throw new Error('Library symlink escapes approved dependency roots');
      const name = basename(lib);
      if (names.has(name) && names.get(name) !== real)
        throw new Error('Conflicting ELF dependencies');
      names.set(name, real);
      copy(real, join(root, 'lib', name));
    }
    for (const name of [
      'DejaVuSans.ttf',
      'DejaVuSans-Bold.ttf',
      'DejaVuSansMono.ttf',
      'DejaVuSerif.ttf',
    ])
      copy(
        join(bundle?.fonts ?? '/usr/share/fonts/truetype/dejavu', name),
        join(root, 'fonts', name),
      );
    mkdirSync(join(root, 'etc'), { mode: 0o755 });
    mkdirSync(join(root, 'etc/fonts'), { mode: 0o755 });
    writeFileSync(join(root, 'etc/empty'), '', { mode: 0o644 });
    writeFileSync(
      join(root, 'etc/fonts/fonts.conf'),
      '<?xml version="1.0"?><fontconfig><dir>/verifier/fonts</dir><cachedir>/tmp/font-cache</cachedir></fontconfig>\n',
      { mode: 0o644 },
    );
    writeFileSync(
      join(root, 'etc/passwd'),
      'verifier:x:10001:10001:Verifier:/tmp:/verifier/bin/node\n',
      { mode: 0o644 },
    );
    writeFileSync(join(root, 'etc/group'), 'verifier:x:10001:\n', { mode: 0o644 });
    writeFileSync(
      join(root, 'etc/nsswitch.conf'),
      'passwd: files\ngroup: files\nhosts: files dns\n',
      { mode: 0o644 },
    );
    for (const path of [
      'src/lib/analyst-verifier/worker.mjs',
      'src/lib/analyst-verifier/images.mjs',
      'scripts/ai/verifier/container-worker.mjs',
    ])
      copy(join(checkout, path), join(root, path));
    if (backend !== 'native-managed') {
      copy(join(checkout, 'scripts/ai/verifier/bubblewrap-guard.mjs'), join(scratch, 'guard.mjs'));
      writeFileSync(join(scratch, 'seccomp.bpf'), socketFilter(), { mode: 0o644 });
    }
    if (backend !== 'bubblewrap') {
      writeFileSync(
        join(root, 'etc/fonts/landlock.conf'),
        `<?xml version="1.0"?><fontconfig><dir>${target}/root/fonts</dir><cachedir prefix="xdg">fontconfig</cachedir></fontconfig>\n`,
        { mode: 0o644 },
      );
      const compiled = spawnSync(
        '/usr/bin/cc',
        [
          '-std=c17',
          '-O2',
          '-Wall',
          '-Wextra',
          '-Werror',
          '-fPIE',
          '-pie',
          '-Wl,-z,relro,-z,now',
          ...(backend === 'native-managed' ? ['-DUMAMI_NATIVE_ONLY'] : []),
          `-DLANDLOCK_CHROME_PATH="browsers/${browser}/${shell}/chrome-headless-shell"`,
          '-o',
          join(scratch, 'landlock-guard'),
          join(checkout, 'scripts/ai/verifier/landlock-guard.c'),
        ],
        { env: host, stdio: 'inherit', timeout: 30_000 },
      );
      if (compiled.status !== 0) throw new Error('Unable to compile the native Landlock guard');
      chmodSync(join(scratch, 'landlock-guard'), 0o755);
    }
    writeFileSync(join(scratch, 'READY'), RUNTIME_MARKER, { mode: 0o644 });
    chmodSync(scratch, 0o755);
    // Never overwrite a deployed stage. Reserve the absent path, then atomically replace
    // only this invocation's empty reservation. Parent must be operator-controlled.
    mkdirSync(target, { mode: 0o700 });
    try {
      renameSync(scratch, target);
    } catch (error) {
      rmdirSync(target);
      throw error;
    }
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

const [target, browsers, backend = 'bubblewrap', libs, fonts, ...extra] = process.argv.slice(2);
if (
  !target ||
  !browsers ||
  !['bubblewrap', 'landlock', 'native-managed'].includes(backend) ||
  extra.length ||
  ((libs || fonts) && (backend === 'bubblewrap' || !libs || !fonts))
)
  throw new Error(
    'Usage: stage-bubblewrap.mjs /absolute/new-runtime /absolute/playwright-cache [bubblewrap|landlock|native-managed] [/absolute/library-dir /absolute/font-dir]',
  );
const bundle = libs && { libs: bundleDirectory(libs), fonts: bundleDirectory(fonts) };
stage(target, bundle ? bundleDirectory(browsers) : browsers, backend, bundle);
console.log(`${backend} runtime staged; run the supported-host proof before use.`);
