import { describe, expect, it, beforeAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadLanguage } from '../dist/core/tree-sitter/runtime.js';
import { Parser, Language } from 'web-tree-sitter';
import { ensureInit } from '../dist/core/tree-sitter/runtime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distGrammarsDir = path.join(__dirname, '..', 'dist', 'grammars', 'grammars');
const sqlWasmPath = path.join(distGrammarsDir, 'tree-sitter-sql.wasm');
const brokenFixture = path.join(__dirname, 'fixtures', 'tree-sitter-sql-abi-broken.wasm');

describe('Grammar ABI compatibility probe', () => {

    describe('detection mechanism', () => {
        // Tests that the broken wasm fixture exhibits the exact failure mode
        // the probe is designed to catch: Language.load() succeeds but
        // Parser.parse() throws a RuntimeError.

        it('loads the ABI-broken fixture successfully (Language metadata intact)', async () => {
            await ensureInit();
            const language = await Language.load(brokenFixture);
            expect(language).toBeDefined();
            expect(language.nodeTypeCount).toBeGreaterThan(0);
        });

        it('crashes on parse with a RuntimeError (the ABI mismatch signature)', async () => {
            await ensureInit();
            const language = await Language.load(brokenFixture);
            const parser = new Parser();
            try {
                parser.setLanguage(language);
                expect(() => parser.parse('')).toThrow(WebAssembly.RuntimeError);
            } finally {
                // The broken external scanner can also trap during deletion.
                // Explicit delete unregisters its GC finalizer before calling WASM.
                try {
                    parser.delete();
                } catch (error) {
                    expect(error).toBeInstanceOf(WebAssembly.RuntimeError);
                }
            }
        });
    });

    describe('loadLanguage integration', () => {
        let language;
        let stderrOutput = '';
        beforeAll(async () => {
            // Substitute the fixture at the loader boundary, without replacing
            // a shared compiled grammar while other test workers are running.
            const originalLoad = Language.load.bind(Language);
            const loader = vi.spyOn(Language, 'load').mockImplementation(input =>
                originalLoad(input === sqlWasmPath ? brokenFixture : input));
            const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
                stderrOutput += String(chunk);
                return true;
            });
            try {
                language = await loadLanguage('sql');
            } finally {
                stderr.mockRestore();
                loader.mockRestore();
            }
        });

        it('returns the Language (not null) despite ABI mismatch', () => {
            // Query compilation and symbol metadata must remain available
            expect(language).not.toBeNull();
            expect(language.nodeTypeCount).toBeGreaterThan(0);
        });

        it('logs a clear ABI-incompatible warning to stderr', () => {
            expect(stderrOutput).toContain('ABI-incompatible');
            expect(stderrOutput).toContain('sql');
            expect(stderrOutput).toContain('parsing is disabled');
        });

        it('mentions the fix (rebuild with pinned CLI)', () => {
            expect(stderrOutput).toContain('Rebuild');
        });
    });
});


describe('ABI probe parser lifecycle', () => {
    it('disposes valid and broken probes before GC can run a throwing finalizer', () => {
        // Run in a fresh Node process: the WASM runtime and its finalizers
        // are process-local, and --expose-gc gives this regression a real GC.
        const script = [
            "import assert from 'node:assert/strict';",
            "import path from 'node:path';",
            "import { Parser, Language } from 'web-tree-sitter';",
            "import { loadLanguage } from './dist/core/tree-sitter/runtime.js';",
            "const originalLoad = Language.load.bind(Language);",
            "Language.load = input => originalLoad(typeof input === 'string' && path.basename(input) === 'tree-sitter-sql.wasm' ? process.argv[1] : input);",
            "let disposals = 0;",
            "const originalDelete = Parser.prototype.delete;",
            "Parser.prototype.delete = function () { disposals++; return originalDelete.call(this); };",
            "assert.ok(await loadLanguage('javascript'));",
            "assert.ok(await loadLanguage('sql'));",
            "for (let i = 0; i < 8; i++) { global.gc(); await new Promise(resolve => setTimeout(resolve, 20)); }",
            "assert.equal(disposals, 2, 'each probe must explicitly dispose its parser');",
        ].join('\n');
        const result = spawnSync(process.execPath, [
            '--expose-gc', '--input-type=module', '-e', script, brokenFixture,
        ], { cwd: path.join(__dirname, '..'), encoding: 'utf-8', timeout: 10000 });
        expect(result.error).toBeUndefined();
        expect(result.signal).toBeNull();
        expect(result.status, result.stderr).toBe(0);
    }, 15000);
});
