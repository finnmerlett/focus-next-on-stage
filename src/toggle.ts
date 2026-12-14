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

/** The line to keep at the same height on screen, and how many screen rows are above it. */
interface Place {
	readonly line: number;
	readonly row: number;
}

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
	let open: () => Thenable<unknown>;
	let file: string;
	// Both editors open with the kept line placed and the rows above it given in pixels, which counts
	// the blank rows a diff shows opposite removed lines.
	if (input instanceof vscode.TabInputTextDiff) {
		const path = activeTabFile();
		const view = editorView(input.modified, column);
		if (!path) {
			log.debug('The active diff isn\'t of a file in the workspace');
			return;
		}
		file = path;
		opened = vscode.Uri.file(file);
		const rows = view && view.place.row + await blankRowsInDiff(input, view.top, view.place.line);
		log.debug(`Switching to the file with line ${view?.place.line} ${rows} rows down, from a diff with line ${view?.top} at the top`);
		const viewState = view && rows !== undefined && codeEditorViewState(view.selections, view.place.line, rows * lineHeight(opened));
		// _workbench.open is the command behind vscode.open. Unlike vscode.open, it passes the editor
		// options on whole, so the editor can open at a given scroll position.
		open = () => vscode.commands.executeCommand('_workbench.open', opened, [groupIndex, { pinned, viewState }]);
	} else if (input instanceof vscode.TabInputText && input.uri.scheme === 'file') {
		file = input.uri.fsPath;
		const args = diffRowOf(model, file)?.command?.arguments ?? [];
		if (!(args[1] instanceof vscode.Uri)) {
			log.debug(`${file} has no changes to show`);
			return;
		}
		opened = args[1];
		const view = editorView(input.uri, column);
		const side = view && codeEditorViewState(view.selections, view.place.line, view.place.row * lineHeight(input.uri));
		const viewState = side && { original: side, modified: side };
		open = () => vscode.commands.executeCommand('_workbench.diff', args[0], args[1], args[2], [groupIndex, { pinned, viewState }]);
	} else {
		log.debug('The active editor isn\'t a text file or a text diff, so there is nothing to switch');
		return;
	}
	await open();
	const editor = await editorShowing(opened, column);
	if (!editor) {
		log.debug(`${opened.toString()} didn't open, so the old editor stays open`);
		return;
	}
	// A preview tab has been replaced by the new one. A pinned tab is closed, unless it has unsaved changes.
	if (tab && group.tabs.includes(tab) && !tab.isActive && !tab.isDirty) {
		await vscode.window.tabGroups.close(tab, true);
	}
}

/**
 * A code editor view state, as VS Code saves and restores it: the cursors, and the line at the top
 * of the view with how far its top edge sits below the top of the view, in pixels. A positive
 * distance puts lines above it in view.
 */
function codeEditorViewState(selections: readonly vscode.Selection[], line: number, pixelsAbove: number) {
	const position = (p: vscode.Position) => ({ lineNumber: p.line + 1, column: p.character + 1 });
	return {
		cursorState: selections.map(s => ({ inSelectionMode: !s.isEmpty, selectionStart: position(s.anchor), position: position(s.active) })),
		viewState: { scrollLeft: 0, firstPosition: { lineNumber: Math.max(line, 0) + 1, column: 1 }, firstPositionDeltaTop: pixelsAbove },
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

/** The row of the file whose click opens a diff: its unstaged row if it has one, otherwise its staged row. */
function diffRowOf(model: InternalModel | undefined, file: string): InternalResource | undefined {
	const repository = model?.repositories
		.filter(r => isInternalRepository(r) && isInside(file, r.root))
		.sort((a, b) => b.root.length - a.root.length)[0];
	if (!repository) {
		return undefined;
	}
	const key = pathKey(file);
	const groups = groupsOf(repository);
	return [groups.workingTreeGroup, groups.indexGroup]
		.map(g => g.resourceStates.find(r => pathKey(r.resourceUri.fsPath) === key && r.command?.command === 'vscode.diff'))
		.find(Boolean);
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
function editorView(uri: vscode.Uri, column: vscode.ViewColumn): { selections: readonly vscode.Selection[]; top: number; place: Place } | undefined {
	const editor = findEditor(uri, column);
	if (!editor) {
		return undefined;
	}
	const top = editor.visibleRanges[0]?.start.line ?? 0;
	const bottom = editor.visibleRanges[editor.visibleRanges.length - 1]?.end.line ?? top;
	const cursor = editor.selection.active.line;
	const inView = editor.visibleRanges.some(range => range.start.line <= cursor && cursor <= range.end.line);
	const line = inView ? cursor : top + Math.round((bottom - top) * OUT_OF_VIEW_ANCHOR);
	return { selections: editor.selections, top, place: { line, row: line - top } };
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
