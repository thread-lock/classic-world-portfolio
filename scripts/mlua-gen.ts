// 순수 Lua 모듈(world/logic/*.lua)을 MSW 의 @Logic 스크립트(.mlua)로 바꾼다.
//
// MSW 에는 require 가 없어서 순수 Lua 모듈을 그대로 불러올 수 없다. 손으로 옮겨 적으면 같은 로직이 두 벌이 되고,
// 한쪽만 고쳤을 때 테스트는 통과하는데 실제 동작이 달라진다. 그래서 원본은 순수 Lua 하나로 두고 여기서 생성한다.
//
// 지원하는 모듈 형태는 일부러 좁게 잡았다. 벗어나면 조용히 넘어가지 않고 오류를 낸다.
//   local M = {}                    모듈 테이블
//   M.NAME = 리터럴                  상수            → property
//   local NAME = 리터럴              모듈 내부 상수    → property
//   local function helper(...)      내부 함수        → method
//   function M.name(...)            공개 함수        → method
//   return M
import luaparse from 'luaparse';

type Node = { type: string; range: [number, number]; [k: string]: unknown };

export interface Generated {
  scriptName: string;
  mlua: string;
}

const HEADER = (source: string) =>
  `-- 생성된 파일입니다. 직접 고치지 마세요. 원본: world/logic/${source}\n` +
  `-- 다시 만들기: npm run gen:mlua   (원본과 다르면 테스트가 실패합니다)\n`;

export function generate(source: string, fileName: string): Generated {
  const ast = luaparse.parse(source, { ranges: true, luaVersion: '5.3', comments: false }) as unknown as { body: Node[] };

  let moduleName = '';
  const consts = new Map<string, string>(); // 이름 → 리터럴 원문
  const helpers = new Set<string>();
  const functions: { name: string; node: Node }[] = [];

  const literal = (n: Node): string | null =>
    ['StringLiteral', 'NumericLiteral', 'BooleanLiteral'].includes(n.type) ? source.slice(n.range[0], n.range[1]) : null;

  for (const stmt of ast.body) {
    const fail = () => { throw new Error(`${fileName}: 지원하지 않는 최상위 문장 (${stmt.type}) at ${stmt.range[0]}`); };
    if (stmt.type === 'LocalStatement') {
      const v = (stmt.variables as Node[])[0]!;
      const init = (stmt.init as Node[])[0];
      if (!init) fail();
      if (init!.type === 'TableConstructorExpression' && (init!.fields as Node[]).length === 0 && moduleName === '') {
        moduleName = v.name as string;
      } else {
        const lit = literal(init!);
        if (lit === null) fail();
        consts.set(v.name as string, lit!);
      }
    } else if (stmt.type === 'AssignmentStatement') {
      const target = (stmt.variables as Node[])[0]!;
      const lit = literal((stmt.init as Node[])[0]!);
      const base = target.base as Node | undefined;
      if (target.type !== 'MemberExpression' || base?.name !== moduleName || lit === null) fail();
      consts.set((target.identifier as Node).name as string, lit!);
    } else if (stmt.type === 'FunctionDeclaration') {
      const id = stmt.identifier as Node;
      if (stmt.isLocal) {
        helpers.add(id.name as string);
        functions.push({ name: id.name as string, node: stmt });
      } else {
        if (id.type !== 'MemberExpression' || (id.base as Node).name !== moduleName) fail();
        functions.push({ name: (id.identifier as Node).name as string, node: stmt });
      }
    } else if (stmt.type !== 'ReturnStatement') {
      fail();
    }
  }
  if (moduleName === '') throw new Error(`${fileName}: 모듈 테이블(local M = {})을 찾지 못함`);

  // 함수 본문 안에서 모듈 함수·상수·내부 함수를 가리키는 곳을 self 접근으로 바꾼다.
  const rewriteBody = (fn: Node): string => {
    const edits: { range: [number, number]; text: string }[] = [];
    const isModuleMember = (n: Node) => n.type === 'MemberExpression' && (n.base as Node).type === 'Identifier' && (n.base as Node).name === moduleName;

    const walk = (n: unknown): void => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n === null || typeof n !== 'object' || typeof (n as Node).type !== 'string') return;
      const node = n as Node;
      switch (node.type) {
        case 'CallExpression': {
          const base = node.base as Node;
          if (isModuleMember(base)) edits.push({ range: base.range, text: `self:${(base.identifier as Node).name}` });
          else if (base.type === 'Identifier' && helpers.has(base.name as string)) edits.push({ range: base.range, text: `self:${base.name}` });
          else walk(base);
          walk(node.arguments);
          return;
        }
        case 'MemberExpression':
          if (isModuleMember(node)) edits.push({ range: node.range, text: `self.${(node.identifier as Node).name}` });
          else walk(node.base); // 점 뒤의 이름은 필드 이름이라 건드리지 않는다
          return;
        case 'Identifier':
          if (consts.has(node.name as string)) edits.push({ range: node.range, text: `self.${node.name}` });
          else if (helpers.has(node.name as string)) throw new Error(`${fileName}: 내부 함수 ${node.name} 를 값으로 넘기는 것은 지원하지 않음`);
          return;
        case 'TableKeyString': walk(node.value); return;            // { key = value } 의 key 는 이름일 뿐
        case 'LocalStatement': walk(node.init); return;             // 새로 선언하는 변수 이름은 건드리지 않는다
        case 'ForGenericStatement': walk(node.iterators); walk(node.body); return;
        case 'ForNumericStatement': walk(node.start); walk(node.end); walk(node.step); walk(node.body); return;
        case 'FunctionDeclaration': walk(node.body); return;
        default:
          for (const [k, v] of Object.entries(node)) if (k !== 'type' && k !== 'range') walk(v);
      }
    };
    walk(fn.body);

    const [start, end] = fn.range;
    const bodyStart = source.indexOf(')', start) + 1;
    const bodyEnd = end - 'end'.length;
    let body = source.slice(bodyStart, bodyEnd);
    for (const e of edits.sort((a, b) => b.range[0] - a.range[0])) {
      body = body.slice(0, e.range[0] - bodyStart) + e.text + body.slice(e.range[1] - bodyStart);
    }
    return body.replace(/^\r?\n/, '').replace(/\s+$/, '');
  };

  // 값을 돌려주는 return 이 하나라도 있는가. 안쪽에 선언된 함수의 return 은 세지 않는다.
  // MSW 는 반환 타입이 any 인 메서드가 값을 돌려주지 않으면 오류로 본다. 돌려주는 값이 없으면 void 로 선언한다.
  const returnsValue = (fn: Node): boolean => {
    let found = false;
    const walk = (n: unknown, top: boolean): void => {
      if (found) return;
      if (Array.isArray(n)) { n.forEach((c) => walk(c, false)); return; }
      if (n === null || typeof n !== 'object' || typeof (n as Node).type !== 'string') return;
      const node = n as Node;
      if (node.type === 'FunctionDeclaration' && !top) return;
      if (node.type === 'ReturnStatement' && (node.arguments as Node[]).length > 0) { found = true; return; }
      for (const [k, v] of Object.entries(node)) if (k !== 'type' && k !== 'range') walk(v, false);
    };
    walk(fn, true);
    return found;
  };

  const scriptName = `${moduleName}Logic`;
  const out: string[] = [HEADER(fileName), '@Logic', `script ${scriptName} extends Logic`, ''];
  for (const [name, raw] of consts) {
    const type = /^['"]/.test(raw) ? 'string' : raw === 'true' || raw === 'false' ? 'boolean' : 'number';
    out.push(`    property ${type} ${name} = ${raw}`);
  }
  if (consts.size > 0) out.push('');
  for (const f of functions) {
    // 인자 기본값은 넣지 않는다. MSW 는 스크립트 메서드의 기본값 인자를 허용하지 않는다(진단: optional parameter is unavailable).
    // 그래서 Lua 원본에서 생략할 수 있던 인자도 MSW 에서 부를 때는 nil 을 직접 넘겨야 한다.
    const params = (f.node.parameters as Node[]).map((p) => `any ${p.name}`).join(', ');
    out.push(`    method ${returnsValue(f.node) ? 'any' : 'void'} ${f.name}(${params})`);
    for (const line of rewriteBody(f.node).split(/\r?\n/)) out.push(line === '' ? '' : `    ${line}`);
    out.push('    end', '');
  }
  out.push('end', '');
  return { scriptName, mlua: out.join('\n') };
}

/**
 * 생성된 .mlua 를 일반 Lua 엔진에서 돌릴 수 있는 모듈로 바꾼다(테스트 전용).
 * 생성기가 만든 형태만 다룬다. MSW 가 이 문법을 받아들이는지는 확인하지 못하지만,
 * self 접근으로 바꾼 뒤에도 로직이 원본과 똑같이 동작하는지는 이것으로 확인한다.
 */
export function toRunnableLua(mlua: string): string {
  const lines = mlua.split('\n').map((line) => {
    if (/^@Logic\s*$/.test(line)) return '';
    if (/^script \w+ extends Logic\s*$/.test(line)) return 'local S = {}';
    if (/^end\s*$/.test(line)) return '';
    const prop = /^    property \w+ (\w+) = (.*)$/.exec(line);
    if (prop) return `S.${prop[1]} = ${prop[2]}`;
    const method = /^    method (?:any|void) (\w+)\((.*)\)\s*$/.exec(line);
    if (method) {
      const names = method[2]!.split(',').map((p) => p.trim()).filter(Boolean).map((p) => /^any (\w+)$/.exec(p)![1]);
      return `function S:${method[1]}(${names.join(', ')})`;
    }
    return line;
  });
  // 원본 모듈처럼 점(.)으로 호출할 수 있게 감싼다. 테스트가 원본과 생성물에 같은 코드를 쓰기 위해서다.
  return `${lines.join('\n')}
local P = {}
for k, v in pairs(S) do
  if type(v) == 'function' then
    P[k] = function(...) return v(S, ...) end
  else
    P[k] = v
  end
end
return P
`;
}
