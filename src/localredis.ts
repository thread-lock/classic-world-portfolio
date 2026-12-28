import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 개발·테스트용 Redis 실행 파일.
// Redis 는 Windows 용을 공식으로 배포하지 않아서, 공개 프로젝트 redis-windows 가 빌드한 파일을 처음 한 번만 내려받는다.
// 버전과 해시를 고정해, 받은 파일이 확인해 둔 것과 다르면 실행하지 않는다.
const WINDOWS_BUILD = {
  version: '8.12.2',
  folder: 'Redis-8.12.2-Windows-x64-msys2',
  sha256: '885bbe7c561448d65b7330a74b173a215a9003ef6299eaf765d6e0f9f775c16a',
};
const DOWNLOAD_URL = `https://github.com/redis-windows/redis-windows/releases/download/${WINDOWS_BUILD.version}/${WINDOWS_BUILD.folder}.zip`;
const CACHE_DIR = fileURLToPath(new URL('../node_modules/.cache/local-redis/', import.meta.url));

/**
 * 쓸 수 있는 redis-server 의 경로를 돌려준다.
 * 1. 환경변수 REDIS_SERVER_PATH (이미 설치된 Redis 를 쓰고 싶을 때)
 * 2. Windows: 내려받은 파일. 없으면 지금 받는다.
 * 3. 그 밖의 운영체제: 설치되어 있는 redis-server
 */
async function redisServerPath(): Promise<string> {
  const custom = process.env.REDIS_SERVER_PATH;
  if (custom) {
    if (!existsSync(custom)) throw new Error(`REDIS_SERVER_PATH 에 파일이 없습니다: ${custom}`);
    return custom;
  }
  if (process.platform !== 'win32') {
    if (spawnSync('redis-server', ['--version']).status === 0) return 'redis-server';
    throw new Error('redis-server 를 찾을 수 없습니다. 설치하거나 REDIS_SERVER_PATH 로 경로를 알려 주세요.');
  }
  const exe = join(CACHE_DIR, WINDOWS_BUILD.folder, 'redis-server.exe');
  if (!existsSync(exe)) await download();
  return exe;
}

async function download(): Promise<void> {
  console.error(`Redis ${WINDOWS_BUILD.version} 을 내려받습니다 (약 16MB, 처음 한 번만)`);
  const res = await fetch(DOWNLOAD_URL, { signal: AbortSignal.timeout(180_000) }).catch((err: Error) => {
    throw new Error(`Redis 를 내려받지 못했습니다(${err.message}). 이미 설치된 Redis 가 있으면 REDIS_SERVER_PATH 로 알려 주세요.`);
  });
  if (!res.ok) throw new Error(`Redis 를 내려받지 못했습니다(HTTP ${res.status}). 이미 설치된 Redis 가 있으면 REDIS_SERVER_PATH 로 알려 주세요.`);
  const zip = Buffer.from(await res.arrayBuffer());
  const hash = createHash('sha256').update(zip).digest('hex');
  if (hash !== WINDOWS_BUILD.sha256) throw new Error(`내려받은 Redis 의 해시가 다릅니다. 실행하지 않습니다: ${hash}`);

  // 임시 폴더에서 다 푼 뒤 이름을 바꾼다. 중간에 끊겨도 반만 풀린 폴더가 완성본으로 남지 않는다.
  await mkdir(CACHE_DIR, { recursive: true });
  const work = await mkdtemp(join(CACHE_DIR, 'tmp-'));
  try {
    await writeFile(join(work, 'redis.zip'), zip);
    // Windows 에 들어 있는 tar 는 zip 도 푼다. PATH 에 다른 tar 가 있을 수 있어 경로를 직접 적는다.
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const run = spawnSync(tar, ['-xf', 'redis.zip'], { cwd: work, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`Redis 압축을 풀지 못했습니다: ${run.error?.message ?? run.stderr}`);
    const target = join(CACHE_DIR, WINDOWS_BUILD.folder);
    await rename(join(work, WINDOWS_BUILD.folder), target).catch((err: Error) => {
      if (!existsSync(join(target, 'redis-server.exe'))) throw err; // 동시에 실행된 다른 쪽이 먼저 끝냈으면 그것을 쓴다
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});

const ping = (port: number) => new Promise<boolean>((resolve) => {
  const s = connect(port, '127.0.0.1', () => s.write('PING\r\n'));
  s.setTimeout(500, () => { s.destroy(); resolve(false); });
  s.once('data', (d) => { s.destroy(); resolve(d.toString().startsWith('+PONG')); });
  s.once('error', () => resolve(false));
});

/** 빈 Redis 를 비어 있는 포트에 띄운다. 이 컴퓨터에서만 접속할 수 있고, 파일로 저장하지 않는다. */
export async function startLocalRedis(): Promise<{ url: string; stop(): Promise<void> }> {
  const exe = await redisServerPath();
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'cwb-redis-'));
  let output = '';
  const child: ChildProcess = spawn(exe, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { cwd: dir, windowsHide: true });
  child.stdout?.on('data', (d) => { output += d; });
  child.stderr?.on('data', (d) => { output += d; });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.once('error', (e) => { output += e.message; resolve(); }); });
  let alive = true;
  void exited.then(() => { alive = false; });
  // 테스트가 도중에 끝나도 Redis 를 남기지 않는다.
  const killOnExit = () => { child.kill(); };
  process.once('exit', killOnExit);

  const stop = async () => {
    process.off('exit', killOnExit);
    child.kill();
    await exited;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const deadline = Date.now() + 15_000;
  while (!(await ping(port))) {
    if (!alive || Date.now() > deadline) {
      await stop();
      throw new Error(`Redis 를 시작하지 못했습니다:\n${output.slice(-2000)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { url: `redis://127.0.0.1:${port}`, stop };
}
