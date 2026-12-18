import path from 'path';
import { normalizeLineEndings } from '../core/lib.js';
import { getLangForFile, checkSyntaxErrors } from '../core/tree-sitter.js';
// Edit-engine is a SYMBOL-FACT CONSUMER. Per docs/toon-constraints §0.5
// symbol facts come from the DB-backed adapter, never the tree-sitter
// extractor. The only call site allowed to extract directly is the
// ingestion path in `./symbol-index.ts`.
//
// The DB reflects the last-indexed disk state, not the in-flight buffer
// (`workingContent`) that mutates between symbol-mode edits in the same
// applyEditList run. That frame gap is closed inside applyEditList by
// the splice ledger (`lineShifts` + `mapDiskLine`), which replays every
// prior in-batch shift to map disk-frame symbol coordinates into the
// current working frame (see the ledger comment there). The ledger is
// NOT a license to put this call site back on direct extraction.
import { loadSymbolInFile } from '../core/indexed-symbols.js';

// ---------------------------------------------------------------------------
// Edit interfaces
// ---------------------------------------------------------------------------

export interface Edit {
    filePath?: string;
    oldText?: string;
    newText?: string;
    isBatch?: boolean;
    disambiguations?: Map<number, { startLine?: number; nearLine?: number }>;
    mode?: 'block' | 'symbol' | 'content';
    block_start?: string;
    block_end?: string;
    replacement_block?: string;
    nearLine?: number;
    symbol?: string;
    oldContent?: string;
    newContent?: string;
}

interface ApplyEditListOptions {
    filePath?: string;
    isBatch?: boolean;
    disambiguations?: Map<number, { startLine?: number; nearLine?: number }>;
}

interface MatchResult {
    index: number;
    matchedText: string;
    strategy: 'exact' | 'trim-trailing' | 'indent-stripped' | 'whitespace-normalized';
}

interface PendingSnapshot {
    symbol: string | undefined;
    originalText: string;
    line: number;
    filePath: string | undefined;
}

interface EditError {
    i: number;
    msg: string;
}

// ---------------------------------------------------------------------------
// Content-match helpers
// ---------------------------------------------------------------------------

// Token boundaries matter: "x + +" is not "x++", and spaces inside quoted
// strings (or a slash-delimited expression/comment) are not formatting.
function lineKey(line: string): string {
    const text = line.trim();
    const tokens = text.match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\/.*$|[\p{L}\p{N}\p{M}_$]+|[()[\]{},;]|[^\s\p{L}\p{N}\p{M}_$()[\]{},;"'\x60/]+|\S/gu) ?? [];
    // An unmatched quote might be part of a multiline literal. Do not
    // normalize the contents of such a line.
    if (tokens.some(t => t === '"' || t === "'" || t === '\x60')) return JSON.stringify([text]);
    return JSON.stringify(tokens);
}

function indentation(line: string): string {
    return line.match(/^[ \t]*/)?.[0] ?? '';
}

// Rebase only when the replacement uses the supplied anchor's indentation.
// If the caller supplied the actual indentation (or a differently formatted
// replacement), preserve their formatting. Reuse known old-to-new indent
// levels rather than treating tabs as a fixed number of spaces.
function rebaseReplacement(replacement: string, supplied: string[], actual: string[]): string {
    const oldLines = supplied.filter(l => l.trim() !== '');
    const actualLines = actual.filter(l => l.trim() !== '');
    const newLines = replacement.split('\n');
    const first = newLines.find(l => l.trim() !== '');
    if (first === undefined || !oldLines.length || !actualLines.length) return replacement;
    const oldBase = indentation(oldLines[0]!);
    const actualBase = indentation(actualLines[0]!);
    if (indentation(first) !== oldBase) return replacement;

    const levels = new Map<string, string | null>([[oldBase, actualBase]]);
    if (oldLines.length === actualLines.length) {
        for (let i = 1; i < oldLines.length; i++) {
            if (lineKey(oldLines[i]!) !== lineKey(actualLines[i]!)) continue;
            const from = indentation(oldLines[i]!);
            const to = indentation(actualLines[i]!);
            if (from === oldBase) continue;
            if (!levels.has(from)) levels.set(from, to);
            else if (levels.get(from) !== to) levels.set(from, null);
        }
    }
    return newLines.map(line => {
        if (!line.trim()) return line;
        const indent = indentation(line);
        const known = levels.get(indent);
        if (known != null) return known + line.slice(indent.length);
        if (indent.startsWith(oldBase)) return actualBase + indent.slice(oldBase.length) + line.slice(indent.length);
        return line;
    }).join('\n');
}

function findMatch(content: string, oldText: string, nearLine: number | undefined): MatchResult | null {
    const normalizedOld = normalizeLineEndings(oldText);
    let best: MatchResult | null = null;
    let bestDistance = Infinity;
    // A supplied line is stronger evidence than an exact match somewhere
    // else. For ties (or no line hint), keep the earlier matching strategy.
    const consider = (candidate: MatchResult, line?: number): boolean => {
        const distance = nearLine
            ? Math.abs((line ?? content.slice(0, candidate.index).split('\n').length) - nearLine)
            : 0;
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
        return bestDistance === 0;
    };

    const exactIdx = findOccurrence(content, normalizedOld, nearLine);
    if (exactIdx !== -1 && consider({ index: exactIdx, matchedText: normalizedOld, strategy: 'exact' })) return best;

    // Trailing whitespace fallback must map BOTH offsets. Consuming the
    // entire last line would delete untouched suffixes after a partial match.
    const contentLines = content.split('\n');
    const oldLines = normalizedOld.split('\n');
    const trimmedContent = contentLines.map(l => l.trimEnd()).join('\n');
    const trimmedOld = oldLines.map(l => l.trimEnd()).join('\n');
    const trimIdx = trimmedOld.length ? findOccurrence(trimmedContent, trimmedOld, nearLine) : -1;
    if (trimIdx !== -1) {
        const origIdx = mapTrimmedIndex(content, trimmedContent, trimIdx);
        const trimmedEnd = trimIdx + trimmedOld.length;
        let endPos = mapTrimmedIndex(content, trimmedContent, trimmedEnd);
        // At a line boundary, include the original trailing whitespace.
        if (trimmedEnd === trimmedContent.length || trimmedContent[trimmedEnd] === '\n') {
            const newline = content.indexOf('\n', endPos);
            endPos = newline === -1 ? content.length : newline;
        }
        if (consider({ index: origIdx, matchedText: content.slice(origIdx, endPos), strategy: 'trim-trailing' })) return best;
    }

    const offsets: number[] = [];
    let offset = 0;
    for (const line of contentLines) {
        offsets.push(offset);
        offset += line.length + 1;
    }
    const searchStart = nearLine ? Math.max(0, Math.floor(nearLine) - 50) : 0;
    const searchEnd = nearLine ? Math.min(contentLines.length, Math.ceil(nearLine) + 50) : contentLines.length;
    const strippedOld = oldLines.map(l => l.trim());
    const strippedContent = contentLines.map(l => l.trim());
    const considerRange = (start: number, end: number, strategy: MatchResult['strategy']): boolean =>
        consider({ index: offsets[start]!, matchedText: contentLines.slice(start, end + 1).join('\n'), strategy }, start + 1);

    // Retain the indentation-only fallback, choosing the closest occurrence
    // rather than the first one in the search window.
    for (let i = searchStart; i < searchEnd && i + strippedOld.length <= contentLines.length; i++) {
        if (strippedOld.every((line, j) => strippedContent[i + j] === line)) {
            if (considerRange(i, i + strippedOld.length - 1, 'indent-stripped')) return best;
        }
    }

    // Whole-line whitespace fallback. Preserve token boundaries and literal
    // text; tolerate blank-line differences only INSIDE the requested range.
    const oldKeys = oldLines.map(lineKey);
    const contentKeys = contentLines.map(lineKey);
    const allowInnerBlanks = !!strippedOld[0] && !!strippedOld[strippedOld.length - 1];
    const keys = allowInnerBlanks ? oldKeys.filter((_, i) => strippedOld[i] !== '') : oldKeys;
    for (let i = searchStart; i < searchEnd; i++) {
        if (contentKeys[i] !== keys[0]) continue;
        let end = i;
        let j = 1;
        for (; j < keys.length; j++) {
            end++;
            if (allowInnerBlanks) {
                while (end < contentLines.length && strippedContent[end] === '') end++;
            }
            if (contentKeys[end] !== keys[j]) break;
        }
        if (j === keys.length && considerRange(i, end, 'whitespace-normalized')) return best;
    }
    return best;
}

function findOccurrence(haystack: string, needle: string, nearLine: number | undefined): number {
    if (!nearLine) return haystack.indexOf(needle);
    // String.indexOf('', position) clamps to EOF, so the occurrence loop
    // below would never terminate for an empty insertion anchor.
    if (needle.length === 0) {
        const lines = haystack.split('\n');
        const count = Math.max(0, Math.min(lines.length - 1, Math.trunc(nearLine) - 1));
        return lines.slice(0, count).reduce((sum, line) => sum + line.length + 1, 0);
    }
    let best = -1;
    let bestDistance = Infinity;
    let pos = 0;
    while (true) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        const lineNum = haystack.slice(0, idx).split('\n').length;
        const distance = Math.abs(lineNum - nearLine);
        if (distance < bestDistance) {
            best = idx;
            bestDistance = distance;
            if (distance === 0) break;
        }
        pos = idx + 1;
    }
    return best;
}

function mapTrimmedIndex(original: string, trimmed: string, trimmedIdx: number): number {
    const trimmedBefore = trimmed.slice(0, trimmedIdx);
    const lineNum = trimmedBefore.split('\n').length - 1;
    const lastNewline = trimmedBefore.lastIndexOf('\n');
    const column = trimmedBefore.length - lastNewline - 1;
    const origLines = original.split('\n');
    let index = 0;
    for (let i = 0; i < lineNum; i++) index += origLines[i]!.length + 1;
    return index + Math.min(column, (origLines[lineNum] ?? '').length);
}

function generateDiagnostic(content: string, oldText: string, editIndex: number, isBatch: boolean | undefined): string {
    const tag = isBatch ? `Edit #${editIndex + 1}: ` : '';
    const oldLines = normalizeLineEndings(oldText).split('\n');
    const firstOldLine = oldLines[0]!.trim();
    const lines = content.split('\n');

    for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.trim().includes(firstOldLine) || // nosemgrep
            (lines[i]!.trim().length > 5 && firstOldLine.includes(lines[i]!.trim()))) { // nosemgrep
            return `${tag}oldContent not found. Near line ${i + 1}.`;
        }
    }

    for (const oldLine of oldLines) {
        const trimmed = oldLine.trim();
        if (!trimmed) continue;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i]!.includes(trimmed)) { // nosemgrep
                return `${tag}oldContent not found. Near line ${i + 1}.`;
            }
        }
    }

    return `${tag}oldContent not found.`;
}

// ---------------------------------------------------------------------------
// applyEditList — pure function, no I/O
// ---------------------------------------------------------------------------

async function applyEditList(content: string, edits: Edit[], { filePath, isBatch, disambiguations }: ApplyEditListOptions = {}): Promise<{ workingContent: string; errors: EditError[]; pendingSnapshots: PendingSnapshot[] }> {
    let workingContent = content;
    const errors: EditError[] = [];
    const pendingSnapshots: PendingSnapshot[] = [];

    // DB-backed symbol lookups return DISK-frame coordinates; every prior splice in
    // this batch shifts the working frame. Replaying the splice ledger maps a disk
    // line into the current frame — without it, the second symbol edit in a batch
    // splices pre-batch coordinates (the silent corruption PR #20 documented as a
    // known limitation; fixed here).
    //
    // Each ledger entry records the 1-based first-replaced line in the working
    // frame at the time of the splice, the line-count delta (added - removed),
    // and `removed` (the line count of the replaced span). `removed` is what
    // makes the inside-replaced-range sentinel possible: a disk line that
    // falls inside a prior shift's replaced span no longer exists in the
    // current working frame, so mapDiskLine returns -1 and symbol mode fails
    // closed with the same overlap error shape (Finding N5 — strengthens the
    // overlap guard from the bare `mappedEnd < mappedStart` clamp).
    const lineShifts: Array<{ start: number; delta: number; removed: number }> = [];
    const mapDiskLine = (line: number): number => {
        let mapped = line;
        for (const s of lineShifts) {
            // Sentinel: the disk line was INSIDE this shift's replaced span
            // (lines s.start .. s.start + s.removed - 1 inclusive), so the
            // original line no longer exists in the working frame. Symbol mode
            // treats -1 as fail-closed (overlap error). Boundaries matter:
            // the FIRST replaced line must poison (a miss there silently
            // splices replaced territory), while the first SURVIVING line
            // (s.start + s.removed) must map normally (a false reject there
            // blocks legitimate adjacent batches).
            if (mapped >= s.start && mapped < s.start + s.removed) {
                return -1;
            }
            if (mapped >= s.start) mapped += s.delta;
        }
        return mapped;
    };

    // Tool line hints refer to the original read, not an intermediate buffer
    // the caller has never seen. Unlike a symbol boundary, a hint inside a
    // replaced span can still guide an intentional follow-up text edit.
    const mapApproxLine = (line: number | undefined): number | undefined => {
        if (line === undefined) return undefined;
        let mapped = line;
        for (const s of lineShifts) {
            if (mapped < s.start) continue;
            if (mapped < s.start + s.removed) {
                mapped = s.start + Math.min(mapped - s.start, Math.max(0, s.removed + s.delta - 1));
            } else {
                mapped += s.delta;
            }
        }
        return mapped;
    };

    for (const [i, edit] of edits.entries()) {
        const tag = isBatch ? `#${i + 1}: ` : '';

        // BLOCK mode
        if (edit.mode === 'block') {
            if (!edit.block_start || !edit.block_end || edit.replacement_block === undefined) {
                errors.push({
                    i,
                    msg: `${tag}block mode requires block_start, block_end, and replacement_block.`,
                });
                continue;
            }

            const lines = workingContent.split('\n');

            // Preserve multiline boundary verification. Match trimmed text
            // first; fall back to horizontal-whitespace equivalent anchors.
            const startInputLines = normalizeLineEndings(edit.block_start).split('\n');
            const endInputLines = normalizeLineEndings(edit.block_end).split('\n');
            const startInput = startInputLines[0]!;
            const endInput = endInputLines[endInputLines.length - 1]!;
            const verifyLines = [...startInputLines.slice(1), ...endInputLines.slice(0, -1)].filter(l => l.trim());
            const dis = disambiguations?.get(i);
            const nearLine = dis?.nearLine ?? mapApproxLine(edit.nearLine);
            type Candidate = { start: number; end: number };
            const collect = (key: (line: string) => string) => {
                const keys = lines.map(key);
                const startKey = key(startInput);
                const endKey = key(endInput);
                const verifyKeys = verifyLines.map(key);
                const candidates: Candidate[] = [];
                let foundStart = false;
                let foundEnd = false;
                for (let s = 0; s < lines.length; s++) {
                    if (keys[s] !== startKey) continue;
                    foundStart = true;
                    for (let e = s; e < lines.length; e++) {
                        if (keys[e] !== endKey) continue;
                        foundEnd = true;
                        let vi = 0;
                        for (let k = s + 1; k < e && vi < verifyKeys.length; k++) {
                            if (keys[k] === verifyKeys[vi]) vi++;
                        }
                        if (vi < verifyKeys.length) continue;
                        candidates.push({ start: s, end: e });
                        break;
                    }
                }
                return { candidates, foundStart, foundEnd };
            };
            const exact = collect(l => l.trim());
            let candidates = exact.candidates;
            const targetLine = dis?.startLine ?? nearLine;
            if (!candidates.length || (targetLine !== undefined && !candidates.some(c => c.start + 1 === targetLine))) {
                const tolerant = collect(lineKey);
                if (!candidates.length) candidates = tolerant.candidates;
                else {
                    // Prefer exact anchors when both strategies find the
                    // same start; allow a closer whitespace-equivalent start.
                    const exactStarts = new Set(candidates.map(c => c.start));
                    candidates = [...candidates, ...tolerant.candidates.filter(c => !exactStarts.has(c.start))];
                }
                if (!candidates.length) {
                    const msg = !tolerant.foundStart ? 'block_start not found in file.'
                        : !tolerant.foundEnd ? 'block_end not found after block_start.'
                        : 'Block anchor verification lines not found between block_start and block_end.';
                    errors.push({ i, msg: tag + msg });
                    continue;
                }
            }

            let chosen: Candidate | undefined;
            if (dis?.startLine !== undefined) {
                chosen = candidates.find(c => c.start === dis.startLine! - 1);
                if (!chosen) {
                    errors.push({ i, msg: tag + 'no match at line ' + dis.startLine + '.' });
                    continue;
                }
            } else if (candidates.length === 1) {
                chosen = candidates[0]!;
            } else if (nearLine !== undefined) {
                candidates.sort((a, b) =>
                    Math.abs(a.start + 1 - nearLine) - Math.abs(b.start + 1 - nearLine)
                );
                chosen = candidates[0]!;
            } else {
                const locs = candidates.map(c => 'lines ' + (c.start + 1) + '-' + (c.end + 1)).join(', ');
                errors.push({ i, msg: tag + 'Ambiguous: ' + locs + '. Provide startLine or nearLine.' });
                continue;
            }

            const normalizedNew = rebaseReplacement(
                normalizeLineEndings(edit.replacement_block),
                [startInput, endInput],
                [lines[chosen.start]!, lines[chosen.end]!],
            );
            const blockAddedLines = normalizedNew.split('\n');
            const blockRemovedCount = chosen.end - chosen.start + 1;
            lines.splice(chosen.start, blockRemovedCount, ...blockAddedLines);
            lineShifts.push({ start: chosen.start + 1, delta: blockAddedLines.length - blockRemovedCount, removed: blockRemovedCount });
            workingContent = lines.join('\n');
            continue;
        }

        // SYMBOL mode
        if (edit.mode === 'symbol') {
            if (!edit.symbol || typeof edit.newText !== 'string') {
                errors.push({ i, msg: tag + 'symbol mode requires symbol and newText.' });
                continue;
            }
            const dis = disambiguations?.get(i);
            const nearLine = dis?.nearLine ?? edit.nearLine;
            // Symbol-mode edits require a file path: the DB-backed lookup
            // below (`loadSymbolInFile`) needs an absolute on-disk path to
            // identify the file in the symbol index. Previously this was
            // implicit — `getLangForFile(undefined)` would have returned
            // null and triggered the same "Unsupported file type" branch.
            // Now we surface the precondition explicitly so the type
            // system can prove it before the DB call.
            if (filePath === undefined) {
                errors.push({ i, msg: `${tag}Unsupported file type.` });
                continue;
            }
            const langName = getLangForFile(filePath);
            if (!langName) {
                errors.push({ i, msg: `${tag}Unsupported file type.` });
                continue;
            }
            const findSymbolOpts: { kindFilter: string; nearLine?: number } = { kindFilter: 'def' };
            if (nearLine !== undefined) findSymbolOpts.nearLine = nearLine;
            // DB-backed read: locate the symbol via the indexed
            // symbol-index for `filePath`. `loadSymbolInFile` ensures the
            // file is freshly indexed (re-parses if the on-disk hash
            // changed) before querying. Returns null when no repo root
            // can be located for the file (e.g. file outside any known
            // project) — that's the same user-facing surface as the
            // prior "symbol queries not available" branch.
            const symbolMatches = await loadSymbolInFile(filePath, edit.symbol!, findSymbolOpts);
            if (symbolMatches === null) {
                errors.push({ i, msg: `${tag}Symbol queries not available for ${langName}. Use block or content mode instead.` });
                continue;
            }
            if (symbolMatches.length === 0) {
                errors.push({ i, msg: `${tag}Symbol not found.` });
                continue;
            }
            if (symbolMatches.length > 1 && !nearLine) {
                errors.push({ i, msg: `${tag}Multiple matches. Use nearLine.` });
                continue;
            }
            const sym = symbolMatches[0];
            if (sym === undefined) {
                errors.push({ i, msg: `${tag}Symbol not found.` });
                continue;
            }
            const startLine = mapDiskLine(sym.line);
            const endLine = mapDiskLine(sym.endLine);
            // Fail closed under three conditions, all using the same overlap
            // error shape (Locked Decision #13 + Finding N5 strengthening):
            //   - startLine === -1: the symbol's first disk line was inside a
            //     prior shift's replaced span — that span no longer exists.
            //   - endLine === -1: same for the last disk line. (Either end
            //     poisoned means the splice cannot proceed honestly.)
            //   - endLine < startLine: classic post-shift inversion (a prior
            //     shrink swung the end past the start).
            if (startLine === -1 || endLine === -1 || endLine < startLine) {
                errors.push({ i, msg: `${tag}Overlapping batch edits target '${edit.symbol}'. Split the batch.` });
                continue;
            }
            const lines = workingContent.split('\n');
            const originalText = lines.slice(startLine - 1, endLine).join('\n');
            const normalizedNew = normalizeLineEndings(edit.newText!);
            const symAddedLines = normalizedNew.split('\n');
            const symRemovedCount = endLine - (startLine - 1);
            lines.splice(startLine - 1, symRemovedCount, ...symAddedLines);
            lineShifts.push({ start: startLine, delta: symAddedLines.length - symRemovedCount, removed: symRemovedCount });
            workingContent = lines.join('\n');
            pendingSnapshots.push({
                symbol: edit.symbol!,
                originalText,
                line: startLine,
                filePath: filePath,
            });
            continue;
        }

        // CONTENT mode
        if (edit.mode === 'content') {
            if (typeof edit.oldContent !== 'string' || typeof edit.newContent !== 'string') {
                errors.push({ i, msg: tag + 'content mode requires oldContent and newContent.' });
                continue;
            }
            const dis = disambiguations?.get(i);
            const nearLine = dis?.nearLine ?? mapApproxLine(edit.nearLine);
            const match = findMatch(workingContent, edit.oldContent!, nearLine);
            if (!match) {
                errors.push({ i, msg: generateDiagnostic(workingContent, edit.oldContent!, i, isBatch) });
                continue;
            }
            const normalizedNew = normalizeLineEndings(edit.newContent!);
            // Finding N1: content-mode mutates `workingContent` via string
            // splicing (no `lines.splice`), but the replacement can still
            // change the line count — and the ledger must record every
            // mutation that can shift subsequent symbol-mode lookups, not
            // just `lines.splice` sites. Compute the 1-based first-replaced
            // line from the match offset (the line containing match.index),
            // the replaced-text line count, and the new-text line count
            // BEFORE mutating so the ledger reflects the pre-mutation frame
            // — symbol-mode mapDiskLine then sees this entry just like a
            // block/symbol splice. The indent-stripped branch re-indents
            // line-by-line (no line-count change relative to normalizedNew),
            // so a single line-count derivation covers both branches.
            const contentStart = workingContent.slice(0, match.index).split('\n').length;
            const contentRemoved = match.matchedText.split('\n').length;
            const contentAdded = normalizedNew.split('\n').length;
            let replacement = normalizedNew;
            if (match.strategy === 'indent-stripped' || match.strategy === 'whitespace-normalized') {
                replacement = rebaseReplacement(normalizedNew, normalizeLineEndings(edit.oldContent).split('\n'), match.matchedText.split('\n'));
            } else if (!match.matchedText.includes('\n') && normalizedNew.includes('\n')) {
                // A whole-line match can begin after indentation, leaving
                // its prefix outside the splice. Relative multiline code
                // needs that same base on its continuation lines.
                const lineStart = match.index === 0 ? 0 : workingContent.lastIndexOf('\n', match.index - 1) + 1;
                const prefix = workingContent.slice(lineStart, match.index);
                const end = match.index + match.matchedText.length;
                const newline = workingContent.indexOf('\n', end);
                const suffix = workingContent.slice(end, newline === -1 ? undefined : newline);
                const newLines = normalizedNew.split('\n');
                if (/^[ \t]+$/.test(prefix) && !suffix.trim()
                    && newLines[0]!.trim() && !indentation(newLines[0]!)
                    && newLines.slice(1).some(l => l.trim() && !indentation(l))) {
                    replacement = rebaseReplacement(normalizedNew, [match.matchedText], [prefix + match.matchedText]).slice(prefix.length);
                }
            }
            if (replacement === match.matchedText) continue;
            // A zero-width insertion of complete lines at a line boundary
            // shifts the original line; it does not replace it.
            const insertsBeforeLine = match.matchedText === ''
                && (match.index === 0 || workingContent[match.index - 1] === '\n')
                && replacement.endsWith('\n');
            workingContent = workingContent.slice(0, match.index) + replacement + workingContent.slice(match.index + match.matchedText.length);
            lineShifts.push({
                start: contentStart,
                delta: contentAdded - contentRemoved,
                removed: insertsBeforeLine ? 0 : contentRemoved,
            });
            continue;
        }
    }

    return { workingContent, errors, pendingSnapshots };
}

// ---------------------------------------------------------------------------
// syntaxWarn — pure computation, no I/O
// ---------------------------------------------------------------------------

async function syntaxWarn(filePath: string, content: string): Promise<string> {
    try {
        const ext = path.extname(filePath).toLowerCase();
        // Suppression list: extensions registered to a grammar whose strict
        // parser will reject the format's idiomatic content.
        //   .mdx   — Markdown with embedded JSX; plain Markdown grammar errors
        //   .jsonc — JSON-with-comments; strict JSON rejects `//` and `/* */`
        //   .json5 — JSON5 (unquoted keys, trailing commas, etc.)
        //   .jsonl, .ndjson — multiple top-level JSON values per file
        // .geojson / .topojson are strict JSON variants and stay un-suppressed.
        if (['.mdx', '.jsonc', '.json5', '.jsonl', '.ndjson'].includes(ext)) return '';
        const langName = getLangForFile(filePath);
        if (!langName) return '';
        const syntaxErrors = await checkSyntaxErrors(content, langName);
        if (!syntaxErrors?.length) return '';
        const locations = syntaxErrors.map(e => `${e.line}:${e.column}`).join(', ');
        // Leading \n gives visual separation when this string is appended to
        // other tool output. The body is plain text — no decorative glyph or
        // emoji. Tool output stays actionable and machine-readable.
        return `\nParse errors at lines ${locations}`;
    } catch {
        return '';
    }
}

export { findMatch, applyEditList, syntaxWarn };
