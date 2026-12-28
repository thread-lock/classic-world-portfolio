// world/mlua 의 MSW 스크립트를 MSW 공식 mLua 언어 서버(@maplestoryworlds/mlua-lsp)로 진단한다.
// Maker 를 설치하거나 로그인하지 않아도 문법, 없는 API, 인자 개수와 타입 오류를 잡는다.
// (월드에서 실제로 실행해 보는 것은 아니다. 실행 중에만 드러나는 문제는 잡지 못한다.)
//
// 언어 서버는 MSW 프로젝트 폴더(RootDesk 가 있는 폴더)를 기준으로 동작하므로, 임시 폴더에 그 형태를 만들어 복사한 뒤 진단한다.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const lspBin = join(dirname(require.resolve('@maplestoryworlds/mlua-lsp/package.json')), 'bin', 'mlua-lsp.js');
const mluaDir = fileURLToPath(new URL('../world/mlua/', import.meta.url));

interface Diagnostic { severity?: string; message: string; line?: number }
interface Report { problems: number; files: number; lines: string[] }

const lsp = (...args: string[]) => spawnSync(process.execPath, [lspBin, ...args], { encoding: 'utf8', timeout: 300_000 });

/** 새 임시 프로젝트와 새 언어 서버로 모든 파일을 한 번 진단한다. */
function checkAll(): Report {
  const project = mkdtempSync(join(tmpdir(), 'cwb-msw-'));
  const report: Report = { problems: 0, files: 0, lines: [] };
  try {
    const desk = join(project, 'RootDesk', 'MyDesk');
    mkdirSync(desk, { recursive: true });
    const files: string[] = [];
    // 생성된 로직을 먼저 진단한다. 언어 서버는 파일을 연 시점에 진단을 만들어 두고 다시 만들지 않아서,
    // 로직을 쓰는 쪽을 먼저 열면 아직 열리지 않은 로직(_GrantBatcherLogic 등)을 '없는 이름'으로 보고한다.
    for (const dir of [join(mluaDir, 'generated'), mluaDir]) {
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.mlua')).sort()) {
        cpSync(join(dir, f), join(desk, f));
        files.push(f);
      }
    }
    report.files = files.length;

    for (const f of files) {
      const run = lsp('diagnose', project, join(desk, f));
      let diagnostics: Diagnostic[];
      try {
        const out = JSON.parse(run.stdout);
        diagnostics = out.diagnostics;
        if (!Array.isArray(diagnostics)) throw new Error('no diagnostics array');
        // 색인이 끝나기 전의 '문제 없음'은 믿을 수 없으므로 통과로 치지 않는다.
        if (out.phase !== 'ready' || out.workspaceLoaded !== true) throw new Error('workspace not ready');
      } catch {
        report.lines.push(`${f}: 진단 결과를 믿을 수 없음\n${run.stdout}\n${run.stderr}`);
        report.problems++;
        continue;
      }
      report.lines.push(`${f}: ${diagnostics.length === 0 ? '문제 없음' : `${diagnostics.length}건`}`);
      for (const d of diagnostics) {
        report.lines.push(`   ${d.line ?? '?'}행 [${d.severity ?? '?'}] ${d.message.replace(/\s+/g, ' ')}`);
      }
      // 없는 멤버나 서비스는 info 등급으로 나오지만 실행하면 오류이므로 등급과 관계없이 전부 문제로 센다.
      report.problems += diagnostics.length;
    }
  } finally {
    lsp('stop', project); // 진단에 쓰인 백그라운드 프로세스를 남기지 않는다
    rmSync(project, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return report;
}

// 위의 순서 문제가 남아 있을 때를 대비해, 문제가 나오면 새 서버로 처음부터 다시 진단한다.
// (같은 서버에 다시 물으면 만들어 둔 진단이 그대로 나온다.)
// 실제 오류는 서버를 새로 띄워도 매번 나오므로 가려지지 않는다. 다시 진단했다는 사실은 출력에 남긴다.
const MAX_ATTEMPTS = 4;
let report = checkAll();
for (let attempt = 2; report.problems > 0 && attempt <= MAX_ATTEMPTS; attempt++) {
  console.log(`문제 ${report.problems}건. 새 언어 서버로 다시 확인합니다 (${attempt}/${MAX_ATTEMPTS})`);
  report = checkAll();
}

console.log(report.lines.join('\n'));
console.log(report.problems === 0 ? `RESULT: OK (${report.files}개 파일)` : `RESULT: FAILED (${report.problems}건)`);
process.exit(report.problems === 0 ? 0 : 1);
