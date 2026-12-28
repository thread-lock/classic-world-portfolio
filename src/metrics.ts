import type { FastifyInstance } from 'fastify';
import type { Pool } from './db.ts';

const BUCKETS_MS = [10, 50, 100, 500, 1000];

/**
 * 운영 지표. 프로메테우스가 읽는 글 형식으로 내보낸다(라이브러리 없이 필요한 것만).
 *   http_requests_total            주소 · 상태 코드별 요청 수
 *   http_request_duration_ms       주소별 응답 시간 분포
 *   db_pool_connections            DB 연결 수(전체, 쉬는 중, 연결을 기다리는 요청)
 *   batches_rejected_total         월드 서버가 보낸 묶음 중 내용이 잘못되어 버려진 것(사냥 보상, 보스 데미지)
 * 주소는 값이 들어가기 전의 모양(/v1/characters/:id)으로 센다. 값을 그대로 쓰면 종류가 끝없이 늘어난다.
 */
export function createMetrics(app: FastifyInstance, pool: Pool) {
  const requests = new Map<string, number>();
  const durations = new Map<string, { buckets: number[]; sum: number; count: number }>();
  const rejected = new Map<string, number>();

  app.addHook('onResponse', async (req, reply) => {
    const route = `${req.method} ${req.routeOptions.url ?? 'unknown'}`;
    const key = `${route}|${reply.statusCode}`;
    requests.set(key, (requests.get(key) ?? 0) + 1);
    let d = durations.get(route);
    if (d === undefined) { d = { buckets: BUCKETS_MS.map(() => 0), sum: 0, count: 0 }; durations.set(route, d); }
    const ms = reply.elapsedTime;
    BUCKETS_MS.forEach((le, i) => { if (ms <= le) d.buckets[i]!++; });
    d.sum += ms;
    d.count++;
  });

  return {
    noteRejected(kind: 'grants' | 'boss') { rejected.set(kind, (rejected.get(kind) ?? 0) + 1); },
    render(): string {
      const out: string[] = ['# TYPE http_requests_total counter'];
      for (const [key, n] of requests) {
        const [route, status] = key.split('|');
        out.push(`http_requests_total{route="${route}",status="${status}"} ${n}`);
      }
      out.push('# TYPE http_request_duration_ms histogram');
      for (const [route, d] of durations) {
        BUCKETS_MS.forEach((le, i) => out.push(`http_request_duration_ms_bucket{route="${route}",le="${le}"} ${d.buckets[i]}`));
        out.push(`http_request_duration_ms_bucket{route="${route}",le="+Inf"} ${d.count}`);
        out.push(`http_request_duration_ms_sum{route="${route}"} ${d.sum.toFixed(1)}`);
        out.push(`http_request_duration_ms_count{route="${route}"} ${d.count}`);
      }
      out.push('# TYPE db_pool_connections gauge');
      out.push(`db_pool_connections{state="total"} ${pool.totalCount}`);
      out.push(`db_pool_connections{state="idle"} ${pool.idleCount}`);
      out.push(`db_pool_connections{state="waiting"} ${pool.waitingCount}`);
      out.push('# TYPE batches_rejected_total counter');
      for (const kind of ['grants', 'boss']) out.push(`batches_rejected_total{kind="${kind}"} ${rejected.get(kind) ?? 0}`);
      return out.join('\n') + '\n';
    },
  };
}
