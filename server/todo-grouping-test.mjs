// Unit tests for the dashboard todo grouping rule in public/app.js.
//
// Rule under test (user spec, 2026-12-03): a finished todo stays in its
// date group (struck through) until its anchor date has fully passed;
// only the next day does it move into 已完成. Anchor = due when set,
// otherwise the Asia/Shanghai date of done_at. Unfinished todos group
// by due exactly as before.
//
// groupTodosForDisplay is a pure function delimited by
// [todo-grouping:start]/[todo-grouping:end] markers in app.js; this test
// extracts and evaluates it, so it always tests the shipped code.
process.env.TZ = 'Asia/Shanghai';

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'public', 'app.js'), 'utf8');
const start = src.indexOf('// [todo-grouping:start]');
const end = src.indexOf('// [todo-grouping:end]');
if (start < 0 || end < 0) throw new Error('grouping markers not found in app.js');
const groupTodosForDisplay = new Function(
  `${src.slice(start, end)}\nreturn groupTodosForDisplay;`)();

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`FAIL - ${name}`); }
}

const TODAY = '2026-12-03';
const todo = (over) => ({ id: Math.random().toString(36).slice(2), title: 't', due: '', remind_at: '', note: '', done: false, done_at: null, tags: [], ...over });
const groupOf = (groups, t) => groups.find((g) => g.rows.includes(t))?.key;

{
  const t = todo({ done: true, due: '2026-12-03', done_at: '2026-12-03T02:00:00.000Z' });
  check('done, due today -> stays in today group', groupOf(groupTodosForDisplay([t], TODAY), t) === 'today');
}
{
  const t = todo({ done: true, due: '2026-12-02', done_at: '2026-12-02T02:00:00.000Z' });
  check('done, due yesterday -> moves to done group', groupOf(groupTodosForDisplay([t], TODAY), t) === 'done');
}
{
  const t = todo({ done: true, due: '2026-12-05', done_at: '2026-12-03T02:00:00.000Z' });
  check('done early, due in future -> stays in upcoming group', groupOf(groupTodosForDisplay([t], TODAY), t) === 'upcoming');
}
{
  // 2026-12-03T02:00Z = 10:00 Asia/Shanghai on Dec 3 (today).
  const t = todo({ done: true, due: '', done_at: '2026-12-03T02:00:00.000Z' });
  check('done today, no due -> stays in nodate group', groupOf(groupTodosForDisplay([t], TODAY), t) === 'nodate');
}
{
  // 2026-12-02T15:00Z = 23:00 Asia/Shanghai on Dec 2 (yesterday).
  const t = todo({ done: true, due: '', done_at: '2026-12-02T15:00:00.000Z' });
  check('done yesterday, no due -> moves to done group', groupOf(groupTodosForDisplay([t], TODAY), t) === 'done');
}
{
  // 2026-12-02T17:30Z = 01:30 Asia/Shanghai on Dec 3 (today, not Dec 2 UTC).
  const t = todo({ done: true, due: '', done_at: '2026-12-02T17:30:00.000Z' });
  check('done_at near midnight uses Asia/Shanghai date', groupOf(groupTodosForDisplay([t], TODAY), t) === 'nodate');
}
{
  const open = todo({ due: '2026-12-02' });
  const openToday = todo({ due: '2026-12-03' });
  const groups = groupTodosForDisplay([open, openToday], TODAY);
  check('unfinished overdue unchanged', groupOf(groups, open) === 'overdue');
  check('unfinished due today unchanged', groupOf(groups, openToday) === 'today');
  check('group counts equal rendered rows', groups.reduce((n, g) => n + g.rows.length, 0) === 2);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
