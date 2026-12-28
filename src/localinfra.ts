import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { startLocalRedis } from './localredis.ts';

/** 포트가 비어 있는지 먼저 확인한다. 그냥 띄우면 내장 PostgreSQL 은 이유 없이(undefined) 실패한다. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', (err: NodeJS.ErrnoException) => reject(err.code === 'EADDRINUSE'
      ? new Error(`포트 ${port} 을(를) 이미 쓰고 있습니다. 먼저 켜 둔 개발 서버나 테스트가 있으면 끄고 다시 실행하세요.`) : err));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
  });
}

const pgCtlPath = async (): Promise<string> => {
  const binaries = await import(`@embedded-postgres/windows-${arch()}`) as { postgres: string };
  return join(dirname(binaries.postgres), 'pg_ctl.exe');
};

/**
 * Windows 의 관리자 계정에서는 postgres.exe 가 바로 실행되기를 거부한다. GitHub Actions 의 Windows 가 그렇다.
 * pg_ctl 은 관리자 권한을 뺀 채로 띄워 주므로, 패키지로 켜지 못했을 때 이것으로 다시 켠다.
 * 출력을 파이프로 받으면 서버가 통로를 물려받아 pg_ctl 이 끝난 것을 알 수 없으므로, 기록은 파일로 남긴다.
 */
async function startPostgresAsAdmin(dir: string, port: number): Promise<void> {
  const pgCtl = await pgCtlPath();
  await new Promise<void>((resolve, reject) => {
    const args = ['start', '-D', dir, '-o', `-p ${port}`, '-l', join(dir, 'server.log'), '-w', '-t', '60'];
    spawn(pgCtl, args, { stdio: 'ignore', windowsHide: true })
      .once('error', reject)
      .once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`PostgreSQL 을 켜지 못했습니다 (pg_ctl 종료 코드 ${code})`))));
  });
}

/**
 * Windows 에서 PostgreSQL 을 스스로 끝내게 한다(pg_ctl stop). 끝냈으면 true.
 * 패키지의 stop 은 Windows 에서 프로세스를 강제로 죽인다(taskkill /f /t). 그 순간 막 만들어진
 * 자식 프로세스 하나가 빠져나가 살아남으면, 그 자식이 출력 통로와 포트를 쥐고 있어서
 * 테스트가 모두 통과하고도 프로세스가 끝나지 않는다. 실제로 전체 테스트를 두 벌 동시에 돌리다 겪었다.
 */
async function stopPostgresGracefully(dir: string): Promise<boolean> {
  if (platform() !== 'win32') return false; // 다른 운영체제에서는 패키지가 SIGINT 로 정상 종료시킨다
  try {
    const pgCtl = await pgCtlPath();
    await new Promise<void>((resolve, reject) => {
      execFile(pgCtl, ['stop', '-D', dir, '-m', 'fast', '-w', '-t', '20'], { timeout: 30_000, windowsHide: true },
        (err) => (err ? reject(err) : resolve()));
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 개발·테스트용: PostgreSQL 과 Redis 를 따로 설치하지 않고 띄운다.
 * PostgreSQL 은 npm 패키지에 들어 있고, Redis 는 처음 한 번 내려받는다(localredis.ts).
 * 진짜 서버이므로 잠금, 트랜잭션, Lua 스크립트가 실제와 같게 동작한다.
 */
export async function startLocalInfra(pgPort: number) {
  await assertPortFree(pgPort);
  const dir = await mkdtemp(join(tmpdir(), 'cwb-pg-'));
  const pg = new EmbeddedPostgres({
    databaseDir: dir, user: 'postgres', password: 'postgres', port: pgPort,
    persistent: true, // 폴더는 아래 stop 에서 직접 지운다. 맡기면 Windows 가 폴더를 늦게 놓아줄 때 종료가 실패한다.
    // 정하지 않으면 Windows 의 언어 설정을 따라가, 영어 Windows 에서는 한글을 저장하지 못한다(WIN1252).
    initdbFlags: ['--encoding=UTF8'],
    onLog: () => {}, onError: () => {},
  });
  await pg.initialise();
  await pg.start().catch(async (err) => {
    if (platform() !== 'win32') throw err;
    await startPostgresAsAdmin(dir, pgPort);
  });
  // 스스로 끝냈으면 패키지의 stop 은 부르지 않는다. 이미 끝난 프로세스의 종료를 기다리며 멈추기 때문이다.
  const stopPg = async () => { if (!(await stopPostgresGracefully(dir))) await pg.stop(); };
  const redis = await startLocalRedis().catch(async (err) => {
    await stopPg(); // Redis 를 못 띄우면 먼저 띄운 PostgreSQL 도 남기지 않는다
    throw err;
  });
  return {
    databaseUrl: `postgres://postgres:postgres@127.0.0.1:${pgPort}/postgres`,
    redisUrl: redis.url,
    async stop() {
      await redis.stop();
      await stopPg();
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    },
  };
}
