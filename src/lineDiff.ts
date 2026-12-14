// Kept free of runtime vscode imports so the unit tests can load it under plain Node.

/** A changed block: `originalLength` lines at `originalStart` replaced by `modifiedLength` lines at `modifiedStart`, 0-based. */
export interface Hunk {
	readonly originalStart: number;
	readonly originalLength: number;
	readonly modifiedStart: number;
	readonly modifiedLength: number;
}

// Past this many changed lines the middle of the diff is treated as one changed block, which keeps
// the work small for files that are mostly rewritten.
const MAX_EDITS = 2000;

/**
 * The changed blocks between two versions of a file, from the shortest edit script (Myers). Lines
 * shared at the start and end are matched first.
 */
export function lineDiff(original: readonly string[], modified: readonly string[]): Hunk[] {
	let start = 0;
	while (start < original.length && start < modified.length && original[start] === modified[start]) {
		start++;
	}
	let originalEnd = original.length;
	let modifiedEnd = modified.length;
	while (originalEnd > start && modifiedEnd > start && original[originalEnd - 1] === modified[modifiedEnd - 1]) {
		originalEnd--;
		modifiedEnd--;
	}
	const a = original.slice(start, originalEnd);
	const b = modified.slice(start, modifiedEnd);
	const hunks: Hunk[] = [];
	let i = 0;
	let j = 0;
	for (const [matchedI, matchedJ] of [...(matchingLines(a, b) ?? []), [a.length, b.length]]) {
		if (matchedI > i || matchedJ > j) {
			hunks.push({ originalStart: start + i, originalLength: matchedI - i, modifiedStart: start + j, modifiedLength: matchedJ - j });
		}
		i = matchedI + 1;
		j = matchedJ + 1;
	}
	return hunks;
}

/**
 * How many blank rows the modified side of a diff shows below line `top` and above line `line`.
 * A side-by-side diff shows blank rows where a change removes more lines than it adds, after the
 * change. An inline diff shows every removed line above the change.
 */
export function blankRowsBetween(hunks: readonly Hunk[], top: number, line: number, inline: boolean): number {
	let rows = 0;
	for (const hunk of hunks) {
		const count = inline ? hunk.originalLength : Math.max(0, hunk.originalLength - hunk.modifiedLength);
		// The blank rows sit below this modified line. -1 is above the first line.
		const below = inline || hunk.modifiedLength === 0 ? hunk.modifiedStart - 1 : hunk.modifiedStart + hunk.modifiedLength - 1;
		if (count > 0 && below >= top && below < line) {
			rows += count;
		}
	}
	return rows;
}

/** The pairs of matching line indexes in a shortest edit script, or undefined past MAX_EDITS. */
function matchingLines(a: readonly string[], b: readonly string[]): [number, number][] | undefined {
	// trace[d] holds, for each diagonal k from -d to d (stepping by 2), the furthest x reached with
	// d edits, at index k + d.
	const trace: Int32Array[] = [];
	const furthest = (d: number, k: number) => trace[d][k + d];
	for (let d = 0; d <= Math.min(a.length + b.length, MAX_EDITS); d++) {
		const row = new Int32Array(2 * d + 1);
		trace.push(row);
		for (let k = -d; k <= d; k += 2) {
			let x = d === 0 ? 0
				: k === -d || (k !== d && furthest(d - 1, k - 1) < furthest(d - 1, k + 1)) ? furthest(d - 1, k + 1)
				: furthest(d - 1, k - 1) + 1;
			let y = x - k;
			while (x < a.length && y < b.length && a[x] === b[y]) {
				x++;
				y++;
			}
			row[k + d] = x;
			if (x >= a.length && y >= b.length) {
				return backtrack(trace, a.length, b.length);
			}
		}
	}
	return undefined;
}

function backtrack(trace: readonly Int32Array[], n: number, m: number): [number, number][] {
	const pairs: [number, number][] = [];
	const furthest = (d: number, k: number) => trace[d][k + d];
	let x = n;
	let y = m;
	for (let d = trace.length - 1; d > 0; d--) {
		const k = x - y;
		const inserted = k === -d || (k !== d && furthest(d - 1, k - 1) < furthest(d - 1, k + 1));
		const previousK = inserted ? k + 1 : k - 1;
		const previousX = furthest(d - 1, previousK);
		const afterEdit = inserted ? previousX : previousX + 1;
		while (x > afterEdit) {
			x--;
			y--;
			pairs.push([x, y]);
		}
		x = previousX;
		y = previousX - previousK;
	}
	while (x > 0 && y > 0) {
		x--;
		y--;
		pairs.push([x, y]);
	}
	return pairs.reverse();
}
