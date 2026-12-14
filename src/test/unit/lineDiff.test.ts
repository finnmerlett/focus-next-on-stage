import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { blankRowsBetween, lineDiff } from '../../lineDiff';

const lines = (text: string) => text.split('');

test('lineDiff finds no changes in equal files', () => {
	assert.deepEqual(lineDiff(lines('abc'), lines('abc')), []);
});

test('lineDiff finds a deletion, an insertion and a replacement', () => {
	assert.deepEqual(lineDiff(lines('abcdefgh'), lines('abdeXfgYZh')), [
		{ originalStart: 2, originalLength: 1, modifiedStart: 2, modifiedLength: 0 },
		{ originalStart: 5, originalLength: 0, modifiedStart: 4, modifiedLength: 1 },
		{ originalStart: 7, originalLength: 0, modifiedStart: 7, modifiedLength: 2 },
	]);
	assert.deepEqual(lineDiff(lines('abcd'), lines('aXYd')), [
		{ originalStart: 1, originalLength: 2, modifiedStart: 1, modifiedLength: 2 },
	]);
});

test('lineDiff handles empty files', () => {
	assert.deepEqual(lineDiff([], lines('ab')), [{ originalStart: 0, originalLength: 0, modifiedStart: 0, modifiedLength: 2 }]);
	assert.deepEqual(lineDiff(lines('ab'), []), [{ originalStart: 0, originalLength: 2, modifiedStart: 0, modifiedLength: 0 }]);
});

test('lineDiff matches the most lines when changes are spread out', () => {
	const original = Array.from({ length: 300 }, (_, i) => `line ${i}`);
	const modified = original.filter(line => !line.endsWith('7')).map(line => line.endsWith('3') ? `${line} changed` : line);
	const hunks = lineDiff(original, modified);
	const kept = original.length - hunks.reduce((sum, hunk) => sum + hunk.originalLength, 0);
	assert.equal(kept, original.filter(line => !line.endsWith('7') && !line.endsWith('3')).length);
});

test('blankRowsBetween counts the rows a side-by-side diff adds after a change that removes lines', () => {
	// Lines 2 to 4 removed and nothing added: 3 blank rows below modified line 1.
	const hunks = [{ originalStart: 2, originalLength: 3, modifiedStart: 2, modifiedLength: 0 }];
	assert.equal(blankRowsBetween(hunks, 0, 10, false), 3);
	assert.equal(blankRowsBetween(hunks, 0, 1, false), 0);
	assert.equal(blankRowsBetween(hunks, 2, 10, false), 0);
	// 3 lines replaced by 1: 2 blank rows below the new line.
	assert.equal(blankRowsBetween([{ originalStart: 5, originalLength: 3, modifiedStart: 5, modifiedLength: 1 }], 0, 10, false), 2);
	// More lines added than removed: no blank rows on the modified side.
	assert.equal(blankRowsBetween([{ originalStart: 5, originalLength: 1, modifiedStart: 5, modifiedLength: 3 }], 0, 10, false), 0);
});

test('blankRowsBetween counts every removed line above the change in an inline diff', () => {
	const hunks = [{ originalStart: 5, originalLength: 3, modifiedStart: 5, modifiedLength: 1 }];
	assert.equal(blankRowsBetween(hunks, 0, 5, true), 3);
	assert.equal(blankRowsBetween(hunks, 0, 4, true), 0);
	assert.equal(blankRowsBetween(hunks, 5, 10, true), 0);
});
