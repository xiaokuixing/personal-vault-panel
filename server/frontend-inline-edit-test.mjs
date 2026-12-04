// Static wiring test for the section inline-edit pattern in the panel
// frontend (public/app.js + public/index.html + public/style.css).
// The three content sections (memory / resources / accounts) must edit
// IN PLACE exactly like the dashboard todos: one editor node relocated
// under the entry card, and deletion confirmed by an inline bar under
// the card instead of a native confirm() dialog. There is no DOM in
// this environment, so this test pins the wiring by source inspection
// — it fails if someone reverts a section to the old top-of-page
// editor or the native confirm() delete.
//
// Run: npm run test:frontend

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const appJs = readFileSync(join(root, 'public', 'app.js'), 'utf8');
const indexHtml = readFileSync(join(root, 'public', 'index.html'), 'utf8');
const styleCss = readFileSync(join(root, 'public', 'style.css'), 'utf8');

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed += 1; console.log(`ok   ${name}`); }
  else { failed += 1; console.log(`FAIL ${name}`); }
}

// ---- index.html: the single nodes the pattern relocates -----------------
check('editor card node exists', indexHtml.includes('id="editor"'));
check('entry delete-confirm bar exists', indexHtml.includes('id="entry-delete-confirm"'));
check('entry delete bar has yes/no buttons',
  indexHtml.includes('id="entry-delete-yes"') && indexHtml.includes('id="entry-delete-no"'));
check('todo delete-confirm bar still exists', indexHtml.includes('id="todo-delete-confirm"'));

// ---- app.js: placement machinery mirrors the todo one -------------------
check('placeEntryEditor defined', appJs.includes('function placeEntryEditor()'));
check('placeEntryDeleteConfirm defined', appJs.includes('function placeEntryDeleteConfirm()'));
check('park helpers defined',
  appJs.includes('function parkEntryEditor()') && appJs.includes('function parkEntryDeleteConfirm()'));
check('todo placement still defined',
  appJs.includes('function placeTodoEditForm()') && appJs.includes('function placeTodoDeleteConfirm()'));
check('renderSectionList restores panels after render',
  appJs.includes('placeEntryEditor();\n  placeEntryDeleteConfirm();'));
check('renderSectionList pulls panels out before the wipe',
  appJs.includes('listEl.contains(editorEl)') && appJs.includes('listEl.contains(entryBar)'));

// Cards carry the anchor the placement looks up, plus a delete button
// next to every edit button (both section renderers).
check('account cards anchor + delete button',
  appJs.includes('data-entry-card="${esc(a.id)}"') && appJs.includes('data-delete-account='));
check('item cards anchor + delete button',
  appJs.includes('data-entry-card="${esc(i.id)}"') && appJs.includes('data-delete-item='));
check('delete buttons wired to the inline bar',
  appJs.includes('toggleEntryDeleteConfirm(b.dataset.deleteAccount)')
  && appJs.includes('toggleEntryDeleteConfirm(b.dataset.deleteItem)'));

// Deletion runs only from the bar, optimistically, via the serial queue.
check('deleteEntryById defined', appJs.includes('async function deleteEntryById(targetId)'));
check('bar yes button runs the delete', appJs.includes("$('entry-delete-yes').addEventListener('click'"));
check('editor delete button routes to the bar, not native confirm',
  !appJs.includes("confirm('确定删除这一条？')"));
check('editor delete handler is the sync bar opener',
  appJs.includes("$('btn-delete').addEventListener('click', () => {"));

// Motion/feedback alignment with the todo pattern.
check('editor cancel folds with slideUp', appJs.includes("slideUp($('editor'))"));
check('editor opens with slideDown + centered scroll',
  appJs.includes("if (wasHidden) slideDown($('editor'));")
  && appJs.includes("block: 'center'"));
check('silent refresh yields to the entry delete bar',
  appJs.includes('if (state.confirmingEntryDeleteId) return true;'));

// ---- style.css: the bar shares the todo bar's styling -------------------
check('entry bar shares todo bar styles',
  styleCss.includes('.todo-delete-confirm, .entry-delete-confirm'));

// ---- settings admin: same inline pattern, no native dialogs -------------
// Strip comments before scanning for dialog calls: several comments
// legitimately *mention* prompt()/confirm() while documenting that the
// panel never calls them. (Block comments in app.js are one-line catch
// fallbacks; full-line // comments carry the mentions.)
const codeOnly = appJs
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('//'))
  .join('\n');
check('no native prompt() calls anywhere in app.js', !/\bprompt\s*\(/.test(codeOnly));
check('no native confirm() calls anywhere in app.js', !/\bconfirm\s*\(/.test(codeOnly));
check('settings tag admin tracks an inline action', appJs.includes('let tagAdminAction = null;'));
check('settings source admin tracks an inline action', appJs.includes('let sourceAdminAction = null;'));
check('tag admin renders a panel under the row', appJs.includes('function tagAdminPanelHtml('));
check('rename panel shared by both admin lists', appJs.includes('function adminRenamePanelHtml('));
check('tag merge picks a target button, not a prompt', appJs.includes('data-tag-merge-into='));
check('tag delete reuses the shared danger bar',
  appJs.includes('class="entry-delete-confirm" data-admin-panel="tag"'));
check('tag rename/merge/delete run via the API',
  appJs.includes('async function saveTagRename()')
  && appJs.includes('async function doTagMerge(')
  && appJs.includes('async function doTagDelete()'));
check('source rename runs via the API', appJs.includes('async function saveSourceRename()'));
check('admin panels reveal with the shared expand helper',
  appJs.includes('function openTagAdminAction(') && appJs.includes('expandInPlace(panel)'));
check('silent refresh yields to an open admin panel',
  appJs.includes('if (tagAdminAction || sourceAdminAction) return true;'));
check('admin action panel styled', styleCss.includes('.admin-action-panel'));

// ---- account label + one-row card actions --------------------------------
check('password button label has no parenthetical',
  appJs.includes('>看密码</a>') && !appJs.includes('看密码（'));
const acctStart = appJs.indexOf('data-entry-card="${esc(a.id)}"');
const acctCard = appJs.slice(acctStart, appJs.indexOf('</article>', acctStart));
check('account card: all actions in the one entry-actions row',
  acctCard.includes('entry-actions') && acctCard.includes('去登录')
  && acctCard.includes('>看密码</a>') && acctCard.includes('data-edit-account')
  && acctCard.includes('data-delete-account'));
const itemStart = appJs.indexOf('data-entry-card="${esc(i.id)}"');
const itemCard = appJs.slice(itemStart, appJs.indexOf('</article>', itemStart));
check('item card: edit + delete in the one entry-actions row',
  itemCard.includes('entry-actions') && itemCard.includes('data-edit-item')
  && itemCard.includes('data-delete-item'));
const todoSide = appJs.slice(appJs.indexOf('<div class="todo-side">'), appJs.indexOf('<div class="todo-side">') + 1200);
check('todo row: edit + delete in the one todo-side row',
  todoSide.includes('data-todo-edit') && todoSide.includes('data-todo-delete'));
check('entry-actions row styled as one wrapping flex row',
  styleCss.includes('.entry-actions {') && styleCss.includes('flex-wrap: wrap'));

// ---- memory date: the day a memory belongs to, not when it was typed --
check('editor has a memory-date input', indexHtml.includes('id="f-date"') && indexHtml.includes('id="date-field"'));
check('date filter is labelled by memory date, not creation date',
  indexHtml.includes('按记忆日期筛选') && !indexHtml.includes('按创建日期筛选'));
check('editor shows the date field for memory only',
  appJs.includes("$('date-field').hidden = state.section !== 'memory'"));
check('editor fills the date from the memory date (created-day fallback)',
  appJs.includes("($('f-date').value = (item && memoryDateOf(item))") || appJs.includes("$('f-date').value = (item && memoryDateOf(item))"));
check('save payload carries the memory date', appJs.includes("payload.date = $('f-date').value"));
check('memoryDateOf prefers the stored date over created',
  appJs.includes('function memoryDateOf(item)') && appJs.includes('return dayInShanghai(item?.created)'));
check('date filter matches the memory date', appJs.includes('memoryDateOf(i) === state.dateFilter'));
check('memory list sorts by memory date desc, then created desc',
  appJs.includes('function compareMemory(a, b)') && appJs.includes('memoryDateOf(b).localeCompare(memoryDateOf(a))'));
check('cards display the memory date', appJs.includes('记忆日期 ${esc(memoryDateOf(i)'));

// ---- pagination: 20 per page, after filter + sort ---------------------
check('page size is fixed at 20', appJs.includes('const PAGE_SIZE = 20'));
check('pagination container exists under the list', indexHtml.includes('id="list-pagination"'));
check('pageSlice clamps an out-of-range page to the last page',
  appJs.includes('function pageSlice(rows)') && appJs.includes('if (state.listPage > totalPages) state.listPage = totalPages'));
check('pageSlice cuts the page out of the filtered rows',
  appJs.includes('rows.slice((state.listPage - 1) * PAGE_SIZE, state.listPage * PAGE_SIZE)'));
check('pagination renders Tabler pagination with prev/next + page numbers',
  appJs.includes('class="pagination') && appJs.includes('data-page=') && appJs.includes('上一页') && appJs.includes('下一页'));
check('both section branches render through the pager',
  appJs.includes('const accounts = pageSlice(sectionCache);') && appJs.includes('const pageItems = pageSlice(items);')
  && appJs.includes('renderPagination(totalRows);'));
check('changing tag/source/search/date filters returns to page 1',
  (appJs.match(/state\.listPage = 1;/g) || []).length >= 5);

// ---- back-to-top floating button ---------------------------------------
check('back-to-top button exists with the Tabler arrow-up icon',
  indexHtml.includes('id="btn-back-top"') && indexHtml.includes('ti-arrow-up'));
check('back-to-top appears after about one viewport of scroll',
  appJs.includes('window.scrollY > window.innerHeight') && appJs.includes("addEventListener('scroll', syncBackTop, { passive: true })"));
check('back-to-top scrolls up with the shared scroll behaviour',
  appJs.includes("window.scrollTo({ top: 0, behavior: scrollBehavior() })"));
check('back-to-top is a fixed floating button in css',
  styleCss.includes('.back-to-top') && styleCss.includes('position: fixed'));

// ---- memory level: editor select, long badge, level chips, guide view --
check('editor has a level select (short default, long option)',
  indexHtml.includes('id="f-level"') && indexHtml.includes('id="level-field"')
  && indexHtml.includes('<option value="short">') && indexHtml.includes('<option value="long">'));
check('editor shows the level field for memory only',
  appJs.includes("$('level-field').hidden = state.section !== 'memory'"));
check('editor fills the level from the item (legacy reads as short)',
  appJs.includes("$('f-level').value = item?.level === 'long' ? 'long' : 'short'"));
check('save payload carries the memory level', appJs.includes("payload.level = $('f-level').value"));
check('level filter chips row exists beside the source chips',
  indexHtml.includes('id="level-chips"') && appJs.includes("chip('long', '长期'") && appJs.includes("chip('short', '短期'"));
check('level filter is applied client-side like the date filter',
  appJs.includes('state.levelFilter') && appJs.includes("(i.level === 'long' ? 'long' : 'short') === state.levelFilter"));
check('long memories get a visible 长期 badge on the card',
  appJs.includes("i.level === 'long' ? '<span class=\"badge bg-blue-lt me-1\">长期</span>'"));
check('panel list fetch always asks for full bodies (never excerpt rows)',
  appJs.includes('&full=1'));
check('settings page has the writing-guide card with a pre to fill',
  indexHtml.includes('id="guide-text"') && indexHtml.includes('写入规范'));
check('settings lazily fetches the guide from /api/guide',
  appJs.includes("api('/api/guide')") && appJs.includes('loadGuideText()'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
