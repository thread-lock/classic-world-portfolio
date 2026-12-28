import { assertPortFree, startLocalInfra } from './localinfra.ts';
import { start } from './server.ts';

// 설치 없이 한 번에 실행: 내장 PostgreSQL + Redis 를 띄우고 API 서버를 시작한다.
const PG_PORT = 54330;
const port = Number(process.env.PORT ?? 3000);

try {
  // 아무것도 띄우기 전에 두 포트를 모두 확인한다. 그래야 실패했을 때 정리할 것이 남지 않는다.
  await assertPortFree(port);
  const infra = await startLocalInfra(PG_PORT);
  const { stop } = await start({ ...infra, serverKey: process.env.SERVER_KEY ?? 'dev-key', port });
  console.log(`dev server on http://127.0.0.1:${port}  (x-server-key: ${process.env.SERVER_KEY ?? 'dev-key'})`);

  process.on('SIGINT', async () => {
    await stop();
    await infra.stop();
    process.exit(0);
  });
} catch (err) {
  console.error(`개발 서버를 시작하지 못했습니다: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
