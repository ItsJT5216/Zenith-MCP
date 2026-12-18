import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findMatch, applyEditList, syntaxWarn } from '../dist/core/edit-engine.js';

const sampleContent = `function hello() {
    console.log("hello");
    return true;
}

function world() {
    console.log("world");
    return false;
}

const x = 42;
`;

// Symbol-mode edits now go through the DB-backed symbol-index path
// (per docs/toon-constraints/constraints.md §0.5: consumers read symbol
// facts from the indexed adapter, not the tree-sitter extractor). Tests
// that exercise symbol-mode therefore need a real file on disk under a
// directory that `findRepoRoot` recognizes as a project root (i.e. has
// a `.git/` entry somewhere above it). This fixture provides exactly
// that: a fresh tempdir per test, with an empty `.git/` marker and the
// sample file written to disk.
let testDir;
let testFilePath;

beforeEach(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-engine-core-'));
    fs.mkdirSync(path.join(testDir, '.git'));
    testFilePath = path.join(testDir, 'test.js');
    fs.writeFileSync(testFilePath, sampleContent);
});

afterEach(() => {
    fs.rmSync(testDir, { recursive: true, force: true });
});

describe('findMatch', () => {
    it('finds exact match', () => {
        const result = findMatch(sampleContent, '    return true;', undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('exact');
    });

    it('finds exact multiline match', () => {
        const old = 'function hello() {\n    console.log("hello");\n    return true;\n}';
        const result = findMatch(sampleContent, old, undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('exact');
    });

    it('returns null for non-matching text', () => {
        const result = findMatch(sampleContent, 'this text does not exist', undefined);
        expect(result).toBeNull();
    });

    it('uses trim-trailing strategy when trailing whitespace differs', () => {
        const content = 'line1   \nline2   \nline3\n';
        const result = findMatch(content, 'line1\nline2', undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('trim-trailing');
    });

    it('uses indent-stripped strategy when indentation differs', () => {
        const content = '    if (true) {\n        doSomething();\n    }\n';
        const result = findMatch(content, 'if (true) {\ndoSomething();\n}', undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('indent-stripped');
    });

    it('prefers exact match over other strategies', () => {
        const content = 'exact line\n    exact line\n';
        const result = findMatch(content, 'exact line', undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('exact');
    });

    it('finds occurrence near specified line', () => {
        const content = 'a\nb\nc\na\nb\nc\n';
        const result = findMatch(content, 'a', 5);
        expect(result).not.toBeNull();
        const linesBefore = content.slice(0, result.index).split('\n').length - 1;
        expect(linesBefore).toBeGreaterThanOrEqual(3);
    });

    it('handles empty content gracefully', () => {
        const result = findMatch('', 'something', undefined);
        expect(result).toBeNull();
    });

    it('handles matching against empty oldText', () => {
        const result = findMatch('content', '', undefined);
        expect(result).not.toBeNull();
        expect(result.strategy).toBe('exact');
    });
});

describe('applyEditList content mode', () => {
    it('replaces exact content match', async () => {
        const edits = [{
            mode: 'content',
            oldContent: '    return true;',
            newContent: '    return false;',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('return false');
        expect(result.workingContent).not.toContain('return true;');
    });

    it('returns error when oldContent not found', async () => {
        const edits = [{
            mode: 'content',
            oldContent: 'nonexistent text here',
            newContent: 'replacement',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0].msg).toContain('not found');
    });

    it('handles multiple content edits in batch', async () => {
        const edits = [
            { mode: 'content', oldContent: '"hello"', newContent: '"hi"' },
            { mode: 'content', oldContent: '"world"', newContent: '"earth"' },
        ];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath, isBatch: true });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('"hi"');
        expect(result.workingContent).toContain('"earth"');
    });

    it('all-or-nothing: failed edit does not modify content', async () => {
        const edits = [
            { mode: 'content', oldContent: '"hello"', newContent: '"hi"' },
            { mode: 'content', oldContent: 'NONEXISTENT', newContent: '"fail"' },
        ];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath, isBatch: true });
        expect(result.errors.length).toBeGreaterThan(0);
    });

    it('reindents content when using indent-stripped strategy', async () => {
        const indented = '    function foo() {\n        return 1;\n    }\n';
        const edits = [{
            mode: 'content',
            oldContent: 'function foo() {\n    return 1;\n}',
            newContent: 'function foo() {\n    return 2;\n}',
        }];
        const result = await applyEditList(indented, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('return 2');
    });
});

describe('applyEditList block mode', () => {
    it('replaces block between start and end markers', async () => {
        const edits = [{
            mode: 'block',
            block_start: 'function hello() {',
            block_end: '}',
            replacement_block: 'function hello() {\n    console.log("replaced");\n}',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('replaced');
        expect(result.workingContent).not.toContain('return true');
    });

    it('returns error when block_start not found', async () => {
        const edits = [{
            mode: 'block',
            block_start: 'function nonexistent() {',
            block_end: '}',
            replacement_block: 'something',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0].msg).toContain('block_start not found');
    });

    it('returns ambiguous error when multiple candidates exist', async () => {
        const ambiguous = `function foo() {
    return 1;
}

function foo() {
    return 2;
}
`;
        const edits = [{
            mode: 'block',
            block_start: 'function foo() {',
            block_end: '}',
            replacement_block: 'replaced',
        }];
        const result = await applyEditList(ambiguous, edits, { filePath: testFilePath });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0].msg).toContain('Ambiguous');
    });

    it('resolves ambiguity with disambiguations map', async () => {
        const ambiguous = `function foo() {
    return 1;
}

function foo() {
    return 2;
}
`;
        const disambiguations = new Map();
        disambiguations.set(0, { startLine: 1 });
        const edits = [{
            mode: 'block',
            block_start: 'function foo() {',
            block_end: '}',
            replacement_block: 'replaced block',
        }];
        const result = await applyEditList(ambiguous, edits, {
            filePath: testFilePath,
            disambiguations,
        });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('replaced block');
    });

    it('replaces block with empty content', async () => {
        const edits = [{
            mode: 'block',
            block_start: 'function hello() {',
            block_end: '}',
            replacement_block: '',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
    });
});

describe('applyEditList symbol mode', () => {
    it('replaces a named symbol', async () => {
        const edits = [{
            mode: 'symbol',
            symbol: 'hello',
            newText: 'function hello() {\n    return "replaced";\n}',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('replaced');
    });

    it('returns error for unknown symbol', async () => {
        const edits = [{
            mode: 'symbol',
            symbol: 'nonexistent',
            newText: 'irrelevant',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0].msg).toContain('Symbol not found');
    });

    it('returns error for unsupported file extension', async () => {
        const edits = [{
            mode: 'symbol',
            symbol: 'hello',
            newText: 'irrelevant',
        }];
        const result = await applyEditList(sampleContent, edits, { filePath: '/tmp/test.xyz' });
        expect(result.errors.length).toBeGreaterThan(0);
        expect(result.errors[0].msg).toContain('Unsupported file type');
    });
});

describe('applyEditList mixed modes', () => {
    it('applies block then content edit sequentially', async () => {
        const edits = [
            {
                mode: 'block',
                block_start: 'function hello() {',
                block_end: '}',
                replacement_block: 'function hello() {\n    return "block";\n}',
            },
            {
                mode: 'content',
                oldContent: 'const x = 42;',
                newContent: 'const x = 99;',
            },
        ];
        const result = await applyEditList(sampleContent, edits, { filePath: testFilePath });
        expect(result.errors).toHaveLength(0);
        expect(result.workingContent).toContain('block');
        expect(result.workingContent).toContain('99');
    });
});

describe('syntaxWarn', () => {
    it('returns empty string for clean JS', async () => {
        const result = await syntaxWarn(testFilePath, 'const x = 1;');
        expect(result).toBe('');
    });

    it('returns empty string for .mdx files', async () => {
        const result = await syntaxWarn('/tmp/test.mdx', 'anything');
        expect(result).toBe('');
    });

    it('returns empty string for .jsonc files', async () => {
        const result = await syntaxWarn('/tmp/test.jsonc', '// comment\n{}');
        expect(result).toBe('');
    });

    it('returns empty string for unknown extensions', async () => {
        const result = await syntaxWarn('/tmp/test.xyz', 'anything');
        expect(result).toBe('');
    });
});

describe('edit whitespace regressions', () => {
    it('matches horizontal spacing without equating quoted strings or split operators', () => {
        const source = '    const x = "a  b";\n';
        expect(findMatch(source, 'const x="a  b";', 1)?.matchedText).toBe('    const x = "a  b";');
        expect(findMatch(source, 'const x="a b";', 1)).toBeNull();
        expect(findMatch('x++;\n', 'x + +;', 1)).toBeNull();
        expect(findMatch('let r = /a  b/;\n', 'let r = /a b/;', 1)).toBeNull();
    });

    it('tolerates extra blank lines inside an otherwise matching content range', () => {
        expect(findMatch('a();\n\nb();\n', 'a();\nb();', 1)?.matchedText).toBe('a();\n\nb();');
    });

    it('does not consume unrelated suffix text in the trailing-whitespace fallback', async () => {
        const source = 'a();   \nb(); c();\n';
        const result = await applyEditList(source, [{
            mode: 'content', oldContent: 'a();\nb();', newContent: 'd();\ne();',
        }]);
        expect(result.errors).toEqual([]);
        expect(result.workingContent).toBe('d();\ne(); c();\n');
    });

    it('prefers the whitespace-equivalent match at the requested line over an exact distant match', () => {
        const source = 'const x=1;\nother();\n    const x = 1;\n';
        const match = findMatch(source, 'const x=1;', 3);
        expect(match?.index).toBe(source.indexOf('    const'));
        expect(match?.matchedText).toBe('    const x = 1;');
    });

    it('reuses file indentation when a block anchor and replacement omit it', async () => {
        const result = await applyEditList('    if (x) {\n        work();\n    }\n', [{
            mode: 'block', block_start: 'if (x) {', block_end: '}',
            replacement_block: 'if (y) {\n    work();\n}',
        }]);
        expect(result.errors).toEqual([]);
        expect(result.workingContent).toBe('    if (y) {\n        work();\n    }\n');
    });

    it('preserves an explicitly formatted outdent when the anchor already has the file indentation', async () => {
        const result = await applyEditList('    work();\n', [{
            mode: 'block', block_start: '    work();', block_end: '    work();',
            replacement_block: 'work();',
        }]);
        expect(result.errors).toEqual([]);
        expect(result.workingContent).toBe('work();\n');
    });

    it('matches block anchors with differing internal spacing and reports a missing end accurately', async () => {
        const source = '    if (x) {\n        return 1;\n    }\n';
        const matched = await applyEditList(source, [{
            mode: 'block', block_start: 'if(x){', block_end: 'return  1;',
            replacement_block: 'if (y) {\n    return 2;',
        }]);
        expect(matched.errors).toEqual([]);
        expect(matched.workingContent).toBe('    if (y) {\n        return 2;\n    }\n');
        const missing = await applyEditList(source, [{
            mode: 'block', block_start: 'if (x) {', block_end: 'return 99;',
            replacement_block: 'unchanged',
        }]);
        expect(missing.errors[0].msg).toContain('block_end');
        expect(missing.workingContent).toBe(source);
    });

    it('keeps relative indentation in a multiline replacement of an indented whole line', async () => {
        const result = await applyEditList('    work();\n', [{
            mode: 'content', oldContent: 'work();', newContent: 'one();\ntwo();',
        }]);
        expect(result.errors).toEqual([]);
        expect(result.workingContent).toBe('    one();\n    two();\n');
    });

    it('uses the original tabs for known indentation levels in content fallback', async () => {
        const result = await applyEditList('\tif (x) {\n\t\twork();\n\t}\n', [{
            mode: 'content', oldContent: '    if (x) {\n        work();\n    }',
            newContent: '    if (y) {\n        work();\n    }',
        }]);
        expect(result.errors).toEqual([]);
        expect(result.workingContent).toBe('\tif (y) {\n\t\twork();\n\t}\n');
    });

    it('reports missing mode-specific inputs as batch errors rather than throwing', async () => {
        const source = 'const x = 1;\n';
        const result = await applyEditList(source, [
            { mode: 'content', oldContent: '1' },
            { mode: 'symbol', symbol: 'x' },
        ], { filePath: testFilePath, isBatch: true });
        expect(result.errors.map(e => e.i)).toEqual([0, 1]);
        expect(result.workingContent).toBe(source);
    });
});
