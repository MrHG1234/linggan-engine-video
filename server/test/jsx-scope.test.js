// P0-1：静态检查前端 .jsx 里有没有「用了没定义的变量」（构建不报、点不到就发现不了的那种）。
// 用 @babel/parser + @babel/traverse 做作用域分析：任何未绑定的标识符（除浏览器/JSX 内置）都算错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default || traverseModule;
const ROOT = resolve(import.meta.dirname, '../../web/src'); // 扫整个 web/src（pages / components / App.jsx …）
const GLOBALS = new Set([
  'window', 'document', 'console', 'navigator', 'location', 'localStorage', 'sessionStorage', 'fetch',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
  'Audio', 'File', 'FileReader', 'FormData', 'Image', 'URL', 'XMLHttpRequest', 'AbortController', 'Blob',
  'Promise', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Math', 'JSON', 'Date', 'Map', 'Set', 'Error',
  'RegExp', 'Infinity', 'NaN', 'undefined', 'null', 'true', 'false', 'arguments', 'globalThis',
  'performance', 'crypto', 'TextEncoder', 'TextDecoder', 'matchMedia', 'alert', 'confirm', 'prompt', 'structuredClone',
  'Element', 'HTMLElement', 'Node', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'MediaStream', 'MediaRecorder',
  'React', 'Intl', 'EventSource', 'Notification', 'ResizeObserver', 'IntersectionObserver', 'isNaN', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'atob', 'btoa',
]);

function files(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) files(p, out);
    else if (n.endsWith('.jsx')) out.push(p);
  }
  return out;
}

test('P0-1 前端 .jsx 没有未定义的标识符（toast is not defined 这类）', () => {
  const bad = [];
  for (const f of files(ROOT)) {
    const code = readFileSync(f, 'utf8');
    let ast;
    try {
      ast = parse(code, { sourceType: 'module', plugins: ['jsx', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'topLevelAwait'] });
    } catch (e) { bad.push(`${f}: 解析失败 ${e.message}`); continue; }
    traverse(ast, {
      Program(path) {
        for (const [name, binding] of Object.entries(path.scope.bindings)) {
          if (!binding) continue;
        }
        // 遍历所有引用，找没有绑定的
        path.traverse({
          ReferencedIdentifier(p) {
            const n = p.node.name;
            if (GLOBALS.has(n)) return;
            if (p.scope.hasBinding(n, true)) return;
            if (p.parentPath.isJSXAttribute()) return;
            bad.push(`${f.replace(ROOT, 'web/src')}:${p.node.loc?.start.line} 未定义 ${n}`);
          },
        });
      },
    });
  }
  assert.deepEqual(bad, [], `前端有未定义标识符：\n${bad.join('\n')}`);
});
