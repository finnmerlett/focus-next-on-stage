import * as vscode from 'vscode';
import { groupsOf, InternalModel, InternalResource, isInternalRepository } from './git';
import { blankRowsBetween, lineDiff } from './lineDiff';
import { isInside, pathKey } from './paths';
import type { Logger } from './scmFocus';
import { activeTabFile } from './tabs';

// How long to wait for the editor of a document that is still loading, such as a staged version.
const EDITOR_TIMEOUT = 1000;
// Where the kept line sits when the cursor is out of view: this far down the visible lines.
const OUT_OF_VIEW_ANCHOR = 0.25;
// How long after opening an editor its top line is still read, while the editor settles.
const SETTLE_TIME = 600;

/**
 * The position whose row to keep at the same height on screen, and how many lines are above its
 * line in view. With word wrap, the row is the one the character sits on.
 */
interface Place {
	readonly line: number;
	readonly character: number;
	readonly row: number;
}

interface EditorView {
	readonly editor: vscode.TextEditor;
	readonly selections: readonly vscode.Selection[];
	/** The first line in view, which can be partly hidden. */
	readonly top: number;
	readonly version: number;
	readonly place: Place;
}

/**
 * The last switch, so that switching straight back puts the earlier editor exactly where it was.
 * A switch counts as straight back when the editor it opened still has the same top line and
 * cursors, and the file hasn't changed. Otherwise the position is worked out again, which can be
 * off by a line or so.
 */
let lastSwitch: {
	readonly opened: string;
	top: number | undefined;
	readonly cursors: string;
	readonly version: number;
	readonly back: { readonly top: number; readonly selections: readonly vscode.Selection[] };
	/** When the switch was, from Date.now(). */
	readonly at: number;
	/** The diff the switch came from, as both sides of it, if it came from a diff. */
	readonly fromDiff?: string;
} | undefined;

// How long after switching from a diff to the file a switch back reopens the same diff, such as
// the staged changes, rather than the unstaged changes.
const SAME_DIFF_FOR = 30_000;

/** Names the editor: the file, or both sides of the diff, and the group it's in. */
const editorKey = (column: vscode.ViewColumn, ...uris: unknown[]) => [column, ...uris.map(String)].join('|');
const cursorsKey = (selections: readonly vscode.Selection[]) => selections.map(s => `${s.anchor.line}:${s.anchor.character}-${s.active.line}:${s.active.character}`).join(',');

/**
 * Switches the active editor between the file and its changes. The cursor stays where it was, and
 * the cursor line stays at the same height on screen. When the cursor is out of view, the line a
 * quarter of the way down the view stays at the same height instead. The new editor opens at that
 * position, so the view doesn't scroll. From the file, it opens the diff that a click on the row of
 * the file shows: unstaged changes if there are any, otherwise staged changes. The new editor
 * replaces the old one in the same tab group.
 */
export async function toggleFileAndChanges(model: InternalModel | undefined, log: Logger): Promise<void> {
	const group = vscode.window.tabGroups.activeTabGroup;
	const column = group.viewColumn;
	// The internal open commands count editor groups from 0, where ViewColumn counts from 1. Passing
	// the view column would open the editor in the next group, or in a new split.
	const groupIndex = column - 1;
	const tab = group.activeTab;
	const input = tab?.input;
	const pinned = !(tab?.isPreview ?? true);
	let opened: vscode.Uri;
	let openedKey: string;
	let open: () => Thenable<unknown>;
	let file: string;
	const shown = input instanceof vscode.TabInputTextDiff ? input.modified : input instanceof vscode.TabInputText ? input.uri : undefined;
	const view = shown && editorView(shown, column);
	const shownKey = input instanceof vscode.TabInputTextDiff ? editorKey(column, input.original, input.modified) : editorKey(column, shown);
	const back = view && lastSwitch && lastSwitch.opened === shownKey && lastSwitch.top === view.top
		&& lastSwitch.cursors === cursorsKey(view.selections) && lastSwitch.version === view.version ? lastSwitch.back : undefined;
	// Switching straight back restores the earlier editor with its top line at the top. Otherwise both
	// editors open with the kept line placed and the rows above it given in pixels, which counts the
	// blank rows a diff shows opposite removed lines.
	const backState = back && codeEditorViewState(back.selections, { line: back.top, character: 0 }, 0);
	if (input instanceof vscode.TabInputTextDiff) {
		const path = activeTabFile();
		if (!path) {
			log.debug('The active diff isn\'t of a file in the workspace');
			return;
		}
		file = path;
		opened = vscode.Uri.file(file);
		openedKey = editorKey(column, opened);
		const rows = !back && view ? await screenRowsAbove(view, wrapped(input.modified, true), log) + await blankRowsInDiff(input, view.top, view.place.line) : undefined;
		const viewState = backState ?? (view && rows !== undefined ? codeEditorViewState(view.selections, view.place, rows * lineHeight(opened)) : undefined);
		// _workbench.open is the command behind vscode.open. Unlike vscode.open, it passes the editor
		// options on whole, so the editor can open at a given scroll position.
		open = () => vscode.commands.executeCommand('_workbench.open', opened, [groupIndex, { pinned, viewState }]);
	} else if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
		file = input.uri.fsPath;
		const sameDiff = lastSwitch?.fromDiff && lastSwitch.opened === shownKey && Date.now() - lastSwitch.at < SAME_DIFF_FOR ? lastSwitch.fromDiff : undefined;
		const args = diffRowOf(model, file, sameDiff)?.command?.arguments ?? [];
		if (!(args[1] instanceof vscode.Uri)) {
			log.debug(`${file} has no changes to show`);
			return;
		}
		opened = args[1];
		openedKey = editorKey(column, args[0], args[1]);
		const rows = !back && view ? await screenRowsAbove(view, wrapped(input.uri, false), log) : undefined;
		const side = backState ?? (view && rows !== undefined ? codeEditorViewState(view.selections, view.place, rows * lineHeight(input.uri)) : undefined);
		const viewState = side && { original: side, modified: side };
		open = () => vscode.commands.executeCommand('_workbench.diff', args[0], args[1], args[2], [groupIndex, { pinned, viewState }]);
	} else {
		log.debug('The active editor isn\'t a text file or a text diff, so there is nothing to switch');
		return;
	}
	log.debug(back ? `Switching straight back to ${opened.toString()}` : `Switching to ${opened.toString()}`);
	await open();
	const editor = await editorShowing(opened, column);
	if (!editor) {
		log.debug(`${opened.toString()} didn't open, so the old editor stays open`);
		return;
	}
	if (view) {
		const record = {
			opened: openedKey, top: editor.visibleRanges[0]?.start.line, cursors: cursorsKey(editor.selections), version: editor.document.version,
			back: { top: view.top, selections: view.selections }, at: Date.now(),
			fromDiff: input instanceof vscode.TabInputTextDiff ? `${input.original}|${input.modified}` : undefined,
		};
		lastSwitch = record;
		followTopLine(editor, record);
	}
	// A preview tab has been replaced by the new one. A pinned tab is closed, unless it has unsaved changes.
	if (tab && group.tabs.includes(tab) && !tab.isActive && !tab.isDirty) {
		await vscode.window.tabGroups.close(tab, true);
	}
}

/**
 * A code editor view state, as VS Code saves and restores it: the cursors, and a position with how
 * far the top edge of its row sits below the top of the view, in pixels. With word wrap, the row is
 * the one the position's character sits on. A positive distance puts rows above it in view.
 */
function codeEditorViewState(selections: readonly vscode.Selection[], at: { line: number; character: number }, pixelsAbove: number) {
	const position = (p: vscode.Position) => ({ lineNumber: p.line + 1, column: p.character + 1 });
	return {
		cursorState: selections.map(s => ({ inSelectionMode: !s.isEmpty, selectionStart: position(s.anchor), position: position(s.active) })),
		viewState: { scrollLeft: 0, firstPosition: { lineNumber: Math.max(at.line, 0) + 1, column: at.character + 1 }, firstPositionDeltaTop: pixelsAbove },
		contributionsState: {},
	};
}

/**
 * How many blank rows the modified side of the diff shows below line `top` and above line `line`.
 * VS Code doesn't give extensions its diff, so the lines are compared here. Whether the diff is
 * inline comes from diffEditor.renderSideBySide. VS Code also shows a side-by-side diff inline in
 * a narrow editor, which extensions can't detect.
 */
async function blankRowsInDiff(input: vscode.TabInputTextDiff, top: number, line: number): Promise<number> {
	const config = vscode.workspace.getConfiguration('diffEditor', input.modified);
	const trim = config.get<boolean>('ignoreTrimWhitespace', true);
	const linesOf = (document: vscode.TextDocument) => document.getText().split(/\r?\n/).map(text => trim ? text.trim() : text);
	const [original, modified] = await Promise.all([input.original, input.modified].map(uri => vscode.workspace.openTextDocument(uri)));
	return blankRowsBetween(lineDiff(linesOf(original), linesOf(modified)), top, line, !config.get<boolean>('renderSideBySide', true));
}

/** The editor line height in pixels, worked out from the settings the same way VS Code does. */
function lineHeight(uri: vscode.Uri): number {
	const config = vscode.workspace.getConfiguration('editor', uri);
	const fontSize = config.get<number>('fontSize', process.platform === 'darwin' ? 12 : 14);
	let height = config.get<number>('lineHeight', 0);
	if (height === 0) {
		height = (process.platform === 'darwin' ? 1.5 : 1.35) * fontSize;
	} else if (height < 8) {
		height *= fontSize;
	}
	return Math.max(Math.round(height), 8);
}

/**
 * The row of the file whose click opens a diff: the one that opens `preferred`, given as both
 * sides of the diff, if there is one, otherwise its unstaged row, otherwise its staged row.
 */
function diffRowOf(model: InternalModel | undefined, file: string, preferred?: string): InternalResource | undefined {
	const repository = model?.repositories
		.filter(r => isInternalRepository(r) && isInside(file, r.root))
		.sort((a, b) => b.root.length - a.root.length)[0];
	if (!repository) {
		return undefined;
	}
	const key = pathKey(file);
	const groups = groupsOf(repository);
	const rows = [groups.workingTreeGroup, groups.indexGroup]
		.map(g => g.resourceStates.find(r => pathKey(r.resourceUri.fsPath) === key && r.command?.command === 'vscode.diff'))
		.filter((row): row is InternalResource => !!row);
	return rows.find(row => `${row.command?.arguments?.[0]}|${row.command?.arguments?.[1]}` === preferred) ?? rows[0];
}

/**
 * The visible editor showing `uri` in `column`, preferring the active one. The two sides of a diff
 * editor have no view column in the API, so an editor without one counts as well.
 */
function findEditor(uri: vscode.Uri, column: vscode.ViewColumn): vscode.TextEditor | undefined {
	const matches = (e: vscode.TextEditor) => e.document.uri.toString() === uri.toString() && (e.viewColumn === column || e.viewColumn === undefined);
	const active = vscode.window.activeTextEditor;
	return active && matches(active) ? active : vscode.window.visibleTextEditors.find(matches);
}

/**
 * The selections and top line of the editor showing `uri` in `column`, and the line to keep in
 * place. The line is the cursor line when the cursor is in view, and otherwise the line
 * OUT_OF_VIEW_ANCHOR of the way down the view.
 */
function editorView(uri: vscode.Uri, column: vscode.ViewColumn): EditorView | undefined {
	const editor = findEditor(uri, column);
	if (!editor) {
		return undefined;
	}
	const top = editor.visibleRanges[0]?.start.line ?? 0;
	const bottom = editor.visibleRanges[editor.visibleRanges.length - 1]?.end.line ?? top;
	const cursor = editor.selection.active.line;
	const inView = editor.visibleRanges.some(range => range.start.line <= cursor && cursor <= range.end.line);
	const line = inView ? cursor : top + Math.round((bottom - top) * OUT_OF_VIEW_ANCHOR);
	const character = inView ? editor.selection.active.character : 0;
	return { editor, selections: editor.selections, top, version: editor.document.version, place: { line, character, row: line - top } };
}

/** The editor showing `uri` in `column`, waiting up to EDITOR_TIMEOUT for it to appear. */
function editorShowing(uri: vscode.Uri, column: vscode.ViewColumn): Promise<vscode.TextEditor | undefined> {
	return new Promise(resolve => {
		const found = findEditor(uri, column);
		if (found) {
			resolve(found);
			return;
		}
		const done = (editor: vscode.TextEditor | undefined) => {
			clearTimeout(timer);
			listener.dispose();
			resolve(editor);
		};
		const listener = vscode.window.onDidChangeVisibleTextEditors(() => {
			const editor = findEditor(uri, column);
			if (editor) {
				done(editor);
			}
		});
		const timer = setTimeout(() => done(undefined), EDITOR_TIMEOUT);
	});
}

/**
 * Keeps `record.top` up to date while a new editor settles, since it can report its first visible
 * line late. After SETTLE_TIME, any change of the top line comes from scrolling.
 */
function followTopLine(editor: vscode.TextEditor, record: { top: number | undefined }): void {
	const listener = vscode.window.onDidChangeTextEditorVisibleRanges(e => {
		if (e.textEditor === editor) {
			record.top = e.visibleRanges[0]?.start.line;
		}
	});
	setTimeout(() => listener.dispose(), SETTLE_TIME);
}

/** Whether the editor wraps long lines. A diff follows diffEditor.wordWrap, which can defer to editor.wordWrap. */
function wrapped(uri: vscode.Uri, diff: boolean): boolean {
	const diffWrap = diff ? vscode.workspace.getConfiguration('diffEditor', uri).get<string>('wordWrap', 'inherit') : 'inherit';
	return diffWrap === 'inherit' ? vscode.workspace.getConfiguration('editor', uri).get<string>('wordWrap', 'off') !== 'off' : diffWrap === 'on';
}

/**
 * How many screen rows are above the kept row in view. Without word wrap that is the number of
 * lines. With it, a long line takes several rows, which VS Code doesn't report to extensions, so
 * the rows are counted by moving the cursor. It starts on the first row fully in view and moves
 * down by as many rows as there are lines left. A wrapped line takes more than one row, so a move
 * never passes the kept line, and the moves add up to the rows. Then it counts the rows of the kept
 * line above the one its character sits on. The cursors are put back afterwards. The blank rows of
 * a diff aren't rows the cursor can be on, so they're counted separately. The
 * focusNextOnStage.countWrappedRows setting turns the counting off.
 */
async function screenRowsAbove(view: EditorView, wraps: boolean, log: Logger): Promise<number> {
	const { editor, place } = view;
	const allowed = vscode.workspace.getConfiguration('focusNextOnStage').get<boolean>('countWrappedRows', true);
	if (!wraps || !allowed || (place.row === 0 && place.character === 0)) {
		return place.row;
	}
	// cursorMove moves the cursor of the focused editor. In a diff that can be the original side, so
	// focus moves to the modified side, which the switch replaces.
	for (const side of ['Primary', 'Secondary']) {
		if (editor !== vscode.window.activeTextEditor) {
			await vscode.commands.executeCommand(`workbench.action.compareEditor.focus${side}Side`);
		}
	}
	if (editor !== vscode.window.activeTextEditor) {
		log.debug(`Can't count the rows above line ${place.line}, because its editor isn't the active one`);
		return place.row;
	}
	try {
		await vscode.commands.executeCommand('cursorMove', { to: 'viewPortTop' });
		let rows = 0;
		for (let moves = 0; moves < 50; moves++) {
			const { line, character } = editor.selection.active;
			if (line > place.line) {
				// A folded region hides lines, so a move went past the kept line.
				log.debug(`Counting the rows above line ${place.line} passed it, at ${line}:${character}`);
				return place.row;
			}
			if (line === place.line) {
				rows += await rowsWithinLine(editor, place, character);
				log.debug(`Counted ${rows} rows above ${place.line}:${place.character}, which has ${place.row} lines above it`);
				return rows;
			}
			await vscode.commands.executeCommand('cursorMove', { to: 'down', by: 'wrappedLine', value: place.line - line });
			rows += place.line - line;
		}
		return place.row;
	} finally {
		editor.selections = view.selections;
	}
}

/**
 * How many rows of the kept line lie from the row starting at `from` to the row its character sits
 * on. The start of that row is found without leaving the row, then the cursor steps down from
 * `from` until it gets there. The cursor never goes below the row, so the editor doesn't scroll.
 */
async function rowsWithinLine(editor: vscode.TextEditor, place: Place, from: number): Promise<number> {
	editor.selection = new vscode.Selection(place.line, place.character, place.line, place.character);
	await vscode.commands.executeCommand('cursorMove', { to: 'wrappedLineStart' });
	const rowStart = editor.selection.active.character;
	if (rowStart <= from) {
		return 0;
	}
	editor.selection = new vscode.Selection(place.line, from, place.line, from);
	let rows = 0;
	for (let moves = 0; moves < 200; moves++) {
		await vscode.commands.executeCommand('cursorMove', { to: 'down', by: 'wrappedLine', value: 1 });
		const { line, character } = editor.selection.active;
		if (line !== place.line || character > rowStart) {
			break;
		}
		rows++;
		if (character === rowStart) {
			break;
		}
	}
	return rows;
}
