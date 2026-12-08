import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
if (!sdk) throw new Error('Set ANDROID_HOME to your Android SDK directory.')
const ndkRoot = join(sdk, 'ndk')
const ndk =
  process.env.ANDROID_NDK_HOME ||
  join(
    ndkRoot,
    readdirSync(ndkRoot).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0]
  )
const host =
  process.platform === 'win32'
    ? 'windows-x86_64'
    : process.platform === 'darwin'
      ? 'darwin-x86_64'
      : 'linux-x86_64'
const bin = join(ndk, 'toolchains', 'llvm', 'prebuilt', host, 'bin')
const workspaceGo = join(
  root,
  '.android-tools',
  'go',
  'bin',
  process.platform === 'win32' ? 'go.exe' : 'go'
)
const go = process.env.SPARKLE_GO || (existsSync(workspaceGo) ? workspaceGo : 'go')
const env = {
  ...process.env,
  GOMODCACHE: join(root, '.android-tools/go-mod'),
  GOCACHE: join(root, '.android-tools/go-cache'),
  GOPATH: join(root, '.android-tools/go-work')
}
const nativeRoot = join(root, 'android/native')
function run(command, args, taskEnv = env) {
  const result = spawnSync(command, args, {
    cwd: nativeRoot,
    env: taskEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32' && command.endsWith('.cmd')
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
}
run(go, ['mod', 'tidy'])
const targets = {
  'arm64-v8a': ['arm64', 'aarch64-linux-android26'],
  'armeabi-v7a': ['arm', 'armv7a-linux-androideabi26'],
  x86_64: ['amd64', 'x86_64-linux-android26']
}
const abis = (process.env.SPARKLE_ANDROID_ABIS || 'arm64-v8a').split(',')
for (const abi of abis) {
  if (!targets[abi]) throw new Error(`Unsupported ABI: ${abi}`)
  const [arch, triple] = targets[abi]
  const output = join(root, 'android/app/build/native', abi)
  mkdirSync(output, { recursive: true })
  const suffix = process.platform === 'win32' ? '.cmd' : ''
  const cc = join(bin, `${triple}-clang${suffix}`)
  const cxx = join(bin, `${triple}-clang++${suffix}`)
  const androidEnv = {
    ...env,
    GOOS: 'android',
    GOARCH: arch,
    GOARM: '7',
    CGO_ENABLED: '1',
    CC: cc,
    CXX: cxx
  }
  console.log(`Building Mihomo for ${abi}`)
  run(
    go,
    [
      'build',
      '-trimpath',
      '-tags',
      'with_gvisor,cmfa',
      '-buildmode=c-shared',
      '-ldflags',
      '-s -w -extldflags=-Wl,-z,max-page-size=16384',
      '-o',
      join(output, 'libmihomo.so'),
      '.'
    ],
    androidEnv
  )
  run(
    cxx,
    [
      '-std=c++17',
      '-shared',
      '-fPIC',
      '-static-libstdc++',
      '-I',
      nativeRoot,
      '-I',
      output,
      join(nativeRoot, 'jni/bridge.cpp'),
      '-L',
      output,
      '-lmihomo',
      '-Wl,-soname,libsparkle.so',
      '-Wl,-z,max-page-size=16384',
      '-o',
      join(output, 'libsparkle.so')
    ],
    androidEnv
  )
}
