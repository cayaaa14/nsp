import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT_DIR = join(import.meta.dir, '..');
const SERVER_DIR = join(ROOT_DIR, 'server');

function collectTsFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Finds `.transaction(...)` calls that are NOT immediately invoked with `(...)`.
 * Because `db.transaction(cb)` returns an async runner function rather than executing
 * `cb` immediately, forgetting the trailing `()` silently skips the entire transaction.
 */
export function findUninvokedTransactionCalls(source: string): number[] {
  const violations: number[] = [];
  const len = source.length;
  let i = 0;

  const skipStringOrComment = (pos: number): number | null => {
    const ch = source[pos];
    const next = source[pos + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      let j = pos + 2;
      while (j < len && source[j] !== '\n') j++;
      return j;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      let j = pos + 2;
      while (j < len - 1 && !(source[j] === '*' && source[j + 1] === '/')) j++;
      return Math.min(len, j + 2);
    }

    // Single/double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = pos + 1;
      while (j < len) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === quote) return j + 1;
        j++;
      }
      return len;
    }

    // Template literal (skip contents, handling ${...} nesting)
    if (ch === '`') {
      let j = pos + 1;
      let braceDepth = 0;
      while (j < len) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (braceDepth === 0 && source[j] === '`') {
          return j + 1;
        }
        if (source[j] === '$' && source[j + 1] === '{') {
          braceDepth++;
          j += 2;
          continue;
        }
        if (braceDepth > 0 && source[j] === '}') {
          braceDepth--;
        }
        j++;
      }
      return len;
    }

    return null;
  };

  while (i < len) {
    const skipped = skipStringOrComment(i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    if (source.startsWith('.transaction', i)) {
      const afterIdent = i + '.transaction'.length;
      // Ensure it is the exact property name `.transaction`
      if (afterIdent < len && /[A-Za-z0-9_$]/.test(source[afterIdent])) {
        i = afterIdent;
        continue;
      }

      let openParen = afterIdent;
      while (openParen < len && /\s/.test(source[openParen])) openParen++;

      if (source[openParen] === '(') {
        // Walk to matching closing paren, skipping strings/comments
        let depth = 1;
        let j = openParen + 1;
        while (j < len && depth > 0) {
          const innerSkip = skipStringOrComment(j);
          if (innerSkip !== null) {
            j = innerSkip;
            continue;
          }
          if (source[j] === '(') depth++;
          else if (source[j] === ')') depth--;
          j++;
        }

        // Skip whitespace/comments after the closing paren
        let afterClose = j;
        while (afterClose < len) {
          if (/\s/.test(source[afterClose])) {
            afterClose++;
            continue;
          }
          const commentSkip =
            (source[afterClose] === '/' && (source[afterClose + 1] === '/' || source[afterClose + 1] === '*'))
              ? skipStringOrComment(afterClose)
              : null;
          if (commentSkip !== null) {
            afterClose = commentSkip;
            continue;
          }
          break;
        }

        if (source[afterClose] !== '(') {
          const lineNo = source.slice(0, i).split('\n').length;
          violations.push(lineNo);
        }

        // Continue scanning inside the transaction body so nested `.transaction(...)` calls are also checked
        i = openParen + 1;
        continue;
      }
    }

    i++;
  }

  return violations;
}

describe('DB Transaction Guardrails', () => {
  test('detector catches uninvoked .transaction(...) and allows invoked .transaction(...)()', () => {
    const bad = `
      async function broken(database: any) {
        await database.transaction(async () => {
          await database.run("DELETE FROM shu_closes WHERE year = ?", ["2025"]);
        });
      }
    `;
    expect(findUninvokedTransactionCalls(bad)).toEqual([3]);

    const good = `
      async function ok(database: any) {
        // Comment mentioning db.transaction(async () => {}) without call
        await database.transaction(async () => {
          await database.transaction(async () => {
            await database.run("SELECT 1");
          })();
        })();
      }
    `;
    expect(findUninvokedTransactionCalls(good)).toEqual([]);
  });

  test('all .transaction(...) calls in server/ must be immediately invoked with ()', () => {
    const files = collectTsFiles(SERVER_DIR);
    const findings: string[] = [];

    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf-8');
      const lines = findUninvokedTransactionCalls(content);
      for (const line of lines) {
        findings.push(`${relative(ROOT_DIR, filePath)}:${line}`);
      }
    }

    expect(findings).toEqual([]);
  });
});
