// Leave notifications on Slack: the real submitLeave / decideLeave / setup code
// from apps-script/Code.gs against in-memory sheets and a fake Slack API behind a
// fake UrlFetchApp. What matters: the right people get the right messages, the
// decision lands in the SAME thread, approvers' messages follow the decision, the
// token never leaks, and Slack going wrong can never break a leave request.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let chain = Promise.resolve();
function t(label, fn) {
  chain = chain.then(function () {
    try { fn(); console.log('PASS', label); } catch (e) { console.log('FAIL', label, '-', e.message); process.exitCode = 1; }
  });
}
function assertEq(a, b, msg) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '') + ' expected ' + JSON.stringify(b) + ' got ' + JSON.stringify(a)); }
function assertTrue(v, msg) { if (!v) throw new Error(msg || 'expected true'); }

function makeSheet(rows) {
  const width = function () { return Math.max.apply(null, rows.map(function (r) { return r.length; }).concat([1])); };
  return {
    rows: rows,
    getDataRange: function () { return { getValues: function () { return rows.map(function (r) { const c = r.slice(); while (c.length < width()) c.push(''); return c; }); } }; },
    appendRow: function (r) { rows.push(r.slice()); },
    getLastRow: function () { return rows.length; },
    getLastColumn: function () { return width(); },
    setFrozenRows: function () {},
    getRange: function (r, c, nr, nc) {
      nr = nr || 1; nc = nc || 1;
      return {
        getValue: function () { const v = (rows[r - 1] || [])[c - 1]; return v === undefined ? '' : v; },
        getValues: function () {
          const out = [];
          for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) { const v = (rows[r - 1 + i] || [])[c - 1 + j]; row.push(v === undefined ? '' : v); } out.push(row); }
          return out;
        },
        setValue: function (v) { while (rows.length < r) rows.push([]); while (rows[r - 1].length < c) rows[r - 1].push(''); rows[r - 1][c - 1] = v; },
        setValues: function (vs) { vs.forEach(function (vr, i) { while (rows.length < r + i) rows.push([]); vr.forEach(function (v, j) { while (rows[r - 1 + i].length < c + j) rows[r - 1 + i].push(''); rows[r - 1 + i][c - 1 + j] = v; }); }); },
        setFontWeight: function () {}, setNumberFormat: function () {}, setDataValidation: function () {}
      };
    }
  };
}

const tz = 'Asia/Kolkata';
function dayKey(offsetDays) {
  const p = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).forEach(function (x) { p[x.type] = x.value; });
  const d = new Date(Number(p.year), Number(p.month) - 1, Number(p.day) + offsetDays);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

const TOKEN = 'xoxb-111-222-secrettokenvalue';
const SLACK_USERS = { 'amar@wiom.in': 'U_AMAR', 'pintoo@wiom.in': 'U_PINTOO', 'lena@wiom.in': 'U_LENA', 'boss@wiom.in': 'U_BOSS' };

// opts: { token, on, approvers, slackUsers, rosterTop, settingsMissing }
function makeEnv(opts) {
  opts = opts || {};
  const sheets = {
    'Employee Master': makeSheet([
      ['Emp ID', 'Employee Name', 'Official Email', 'Department', 'Designation', 'Shift Start', 'Shift End', 'Weekly Off Day', 'Status'],
      ['E1', 'Amar Kumar', 'amar@wiom.in', 'PFT', 'Advisor', '10:00', '19:00', 'Sunday', 'Active'],
      ['E2', 'Pintoo', 'pintoo@wiom.in', 'PFT', 'Advisor', '10:00', '19:00', 'Sunday', 'Active'],
      ['E3', 'Lena Lead', 'lena@wiom.in', 'PFT', 'Team Lead', '10:00', '19:00', 'Sunday', 'Active'],
      ['E4', 'Big Boss', 'boss@wiom.in', 'PFT', 'Manager', '10:00', '19:00', 'Sunday', 'Active']
    ])
  };
  if (!opts.settingsMissing) {
    const rows = [['Setting', 'Value', 'Notes']];
    if (opts.on !== undefined) rows.push(['Leave Slack Notifications', opts.on, '']);
    if (opts.approvers !== undefined) rows.push(['Leave Approver Emails', opts.approvers, '']);
    sheets['Settings'] = makeSheet(rows);
  }
  if (opts.rosterTop) sheets['Roster'] = makeSheet(opts.rosterTop);

  const env = { calls: [], props: {}, cache: {}, locked: false, lockedDuringCall: false, ts: 0, slackUsers: opts.slackUsers || SLACK_USERS, fail: {}, sheets: sheets, updates: [] };
  if (opts.token !== undefined) env.props.SLACK_BOT_TOKEN = opts.token;

  function slackReply(method, body, token) {
    if (env.fail[method] && env.fail[method](body)) return env.fail[method](body);
    if (method === 'auth.test') return token === TOKEN ? { ok: true, team: 'Wiom', user: 'pft_attendance' } : { ok: false, error: 'invalid_auth' };
    if (method === 'users.lookupByEmail') {
      const id = env.slackUsers[body.email];
      return id ? { ok: true, user: { id: id } } : { ok: false, error: 'users_not_found' };
    }
    if (method === 'chat.postMessage') {
      if (body.thread_ts && body.channel === 'D_GONE') return { ok: false, error: 'channel_not_found' };
      env.ts += 1;
      const channel = body.channel.indexOf('U_') === 0 ? 'D' + body.channel : body.channel;
      return { ok: true, channel: channel, ts: '1700000000.' + String(env.ts).padStart(6, '0') };
    }
    if (method === 'chat.update') return { ok: true, channel: body.channel, ts: body.ts };
    return { ok: false, error: 'unknown_method' };
  }

  const sandbox = {
    console: { log: function () {}, error: function (m) { env.errors = (env.errors || []).concat([String(m)]); } },
    SpreadsheetApp: { getActiveSpreadsheet: function () { return { getSheetByName: function (n) { return sheets[n] || null; }, insertSheet: function (n) { sheets[n] = makeSheet([]); return sheets[n]; } }; }, getUi: function () { throw new Error('no ui'); } },
    Session: { getScriptTimeZone: function () { return tz; }, getEffectiveUser: function () { return { getEmail: function () { return opts.me === undefined ? 'boss@wiom.in' : opts.me; } }; } },
    LockService: { getScriptLock: function () { return { waitLock: function () { env.locked = true; }, releaseLock: function () { env.locked = false; } }; } },
    PropertiesService: { getScriptProperties: function () { return { getProperty: function (k) { return env.props[k] === undefined ? null : env.props[k]; }, setProperty: function (k, v) { env.props[k] = v; } }; } },
    CacheService: { getScriptCache: function () { return { get: function (k) { return env.cache[k] === undefined ? null : env.cache[k]; }, put: function (k, v) { env.cache[k] = v; } }; } },
    UrlFetchApp: {
      fetch: function (url, o) {
        if (env.locked) env.lockedDuringCall = true;
        const method = url.replace('https://slack.com/api/', '');
        const auth = (o.headers || {}).Authorization || '';
        const isJson = /json/.test(o.contentType || '');
        const body = isJson ? JSON.parse(o.payload) : (o.payload || {});
        const call = { method: method, body: body, json: isJson, auth: auth };
        env.calls.push(call);
        if (method === 'chat.update') env.updates.push(call);
        if (env.httpDown) return { getResponseCode: function () { return 503; }, getContentText: function () { return '<html>down</html>'; } };
        const reply = slackReply(method, body, auth.replace('Bearer ', ''));
        return { getResponseCode: function () { return 200; }, getContentText: function () { return JSON.stringify(reply); } };
      }
    },
    Utilities: {
      formatDate: function (d, zone, fmt) {
        const p = {};
        new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).forEach(function (x) { p[x.type] = x.value; });
        return fmt.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute);
      }
    },
    HtmlService: {}, ContentService: {}
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'Code.gs'), 'utf8'), sandbox);
  env.A = vm.runInContext('ACTIONS', sandbox);
  env.run = function (code) { return vm.runInContext(code, sandbox); };
  env.sandbox = sandbox;
  env.leaveRows = function () { return sheets['Leave Requests'] ? sheets['Leave Requests'].rows : []; };
  env.posts = function () { return env.calls.filter(function (c) { return c.method === 'chat.postMessage'; }); };
  env.submit = function (email, type, dates, note, id) { return env.A.submitLeave({ email: email, type: type, dates: dates.join(','), note: note, requestId: id }); };
  env.decide = function (email, ids, decision) { return env.A.decideLeave({ email: email, ids: ids.join(','), decision: decision }); };
  env.clear = function () { env.calls.length = 0; env.updates.length = 0; };
  return env;
}
const blockText = function (call) { return JSON.stringify(call.body.blocks); };
const on = function (extra) { return Object.assign({ token: TOKEN, on: 'On', approvers: 'lena@wiom.in' }, extra || {}); };

// ---------- off unless fully set up ----------
t('nothing is sent until Slack is connected AND switched on (no token / no setting / Off / no Settings tab) — requests still work', () => {
  [{}, { on: 'On', approvers: 'lena@wiom.in' }, { token: TOKEN }, { token: TOKEN, on: 'Off', approvers: 'lena@wiom.in' }, { token: TOKEN, settingsMissing: true }].forEach((o, i) => {
    const env = makeEnv(o);
    const r = env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'r' + i);
    assertEq(r.success, true, 'case ' + i);
    assertEq(env.calls.length, 0, 'case ' + i);
  });
});

// ---------- submit ----------
t('submit: the advisor gets "Request raised", the approver gets "Approval needed" — both direct messages, by official email', () => {
  const env = makeEnv(on());
  const day = dayKey(3);
  const r = env.submit('amar@wiom.in', 'L', [day], 'family function', 'req-1');
  assertEq(r.success, true);
  const posts = env.posts();
  assertEq(posts.map((c) => c.body.channel), ['U_AMAR', 'U_LENA']);
  assertTrue(blockText(posts[0]).indexOf('Request raised') > -1 && blockText(posts[0]).indexOf('family function') > -1 && blockText(posts[0]).indexOf('Pending approval') > -1);
  assertTrue(blockText(posts[1]).indexOf('Approval needed') > -1 && blockText(posts[1]).indexOf('Amar Kumar') > -1);
  assertTrue(blockText(posts[1]).indexOf('Review in the dashboard') > -1 && /github\.io/.test(blockText(posts[1])), 'button to the dashboard');
  assertTrue(posts.every((c) => c.json && c.auth === 'Bearer ' + TOKEN && c.body.text), 'bearer token, JSON body, plain-text fallback');
  const lookups = env.calls.filter((c) => c.method === 'users.lookupByEmail');
  assertTrue(lookups.length === 2 && lookups.every((c) => !c.json), 'lookups are form-encoded, not JSON');
});

t('submit: where the messages live is saved on the request rows (advisor thread + approver messages) and the column gets a header', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3), dayKey(4), dayKey(5)], '', 'req-2');
  const rows = env.leaveRows();
  assertEq(rows[0][11], 'Slack Thread (auto)');
  const refs = [1, 2, 3].map((i) => JSON.parse(rows[i][11]));
  assertEq(refs[0], refs[1]); assertEq(refs[1], refs[2]);
  assertEq(refs[0].c, 'DU_AMAR');
  assertTrue(/^1700000000\.\d+$/.test(refs[0].t));
  assertEq(refs[0].a.length, 1);
  assertEq(refs[0].a[0][0], 'DU_LENA');
});

t('submit: a multi-day request is ONE message per person, with the days as a range', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3), dayKey(4), dayKey(5)], '', 'req-3');
  assertEq(env.posts().length, 2);
  assertTrue(/to .* \(3 days\)/.test(blockText(env.posts()[0])), blockText(env.posts()[0]));
});

t('submit: approvers are the Settings list — several allowed, duplicates and junk dropped, the requester never messaged as their own approver', () => {
  const env = makeEnv(on({ approvers: 'lena@wiom.in; boss@wiom.in, lena@wiom.in, not-an-email, amar@wiom.in' }));
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-4');
  assertEq(env.posts().map((c) => c.body.channel), ['U_AMAR', 'U_LENA', 'U_BOSS']);
  const env2 = makeEnv(on({ approvers: '' }));
  env2.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-5');
  assertEq(env2.posts().map((c) => c.body.channel), ['U_AMAR'], 'no approvers listed: only the advisor');
});

t('submit: the approver message includes the advisor\'s available paid leaves when the Roster tab has them', () => {
  const top = [['Available leaves', 'Amar Kumar', 'Pintoo'], ['Q4', 2, 0]];
  const env = makeEnv(on({ rosterTop: top }));
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-6');
  const txt = blockText(env.posts()[1]);
  assertTrue(txt.indexOf('Paid leaves available') > -1 && txt.indexOf('2 (Q4)') > -1, txt);
  assertTrue(blockText(env.posts()[0]).indexOf('Paid leaves') === -1, 'the advisor\'s own message does not repeat it');
});

t('submit: retrying the same request (lost reply) does not message anyone twice', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-7');
  env.clear();
  const again = env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-7');
  assertEq([again.success, again.duplicate, env.calls.length], [true, true, 0]);
});

t('submit: a refused request (e.g. overlapping day) sends nothing', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-8');
  env.clear();
  const r = env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-9');
  assertEq([r.success, env.calls.length], [false, 0]);
});

// ---------- decide ----------
t('approve: the decision is a REPLY in the advisor\'s own thread (same channel + thread timestamp), not a new message', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-10');
  const ref = JSON.parse(env.leaveRows()[1][11]);
  env.clear();
  const r = env.decide('lena@wiom.in', ['req-10'], 'Approved');
  assertEq(r.success, true);
  const posts = env.posts();
  assertEq(posts.length, 1);
  assertEq([posts[0].body.channel, posts[0].body.thread_ts], [ref.c, ref.t]);
  assertTrue(blockText(posts[0]).indexOf('Approved') > -1 && blockText(posts[0]).indexOf('Lena Lead') > -1);
  assertEq(env.calls.filter((c) => c.method === 'users.lookupByEmail').length, 0, 'no lookup needed: the thread is known');
});

t('reject: same thread, with the rejection wording', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'HD', [dayKey(3)], '', 'req-11');
  env.clear();
  env.decide('lena@wiom.in', ['req-11'], 'Rejected');
  const txt = blockText(env.posts()[0]);
  assertTrue(txt.indexOf('Rejected') > -1 && txt.indexOf('talk to your team lead') > -1 && txt.indexOf('Half Day') > -1, txt);
  assertTrue(!!env.posts()[0].body.thread_ts);
});

t('the approvers\' messages are edited to show the decision (and lose the button), so nothing looks pending', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-12');
  const ref = JSON.parse(env.leaveRows()[1][11]);
  env.clear();
  env.decide('lena@wiom.in', ['req-12'], 'Approved');
  assertEq(env.updates.length, 1);
  assertEq([env.updates[0].body.channel, env.updates[0].body.ts], ref.a[0]);
  const txt = blockText(env.updates[0]);
  assertTrue(txt.indexOf('Approved') > -1 && txt.indexOf('"actions"') === -1, txt);
});

t('reopen: no message to the advisor; the approvers\' message goes back to "Approval needed" with its button', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-13');
  env.decide('lena@wiom.in', ['req-13'], 'Approved');
  env.clear();
  env.decide('lena@wiom.in', ['req-13'], 'Pending');
  assertEq(env.posts().length, 0);
  assertEq(env.updates.length, 1);
  assertTrue(blockText(env.updates[0]).indexOf('Approval needed') > -1 && blockText(env.updates[0]).indexOf('"actions"') > -1);
});

t('repeating the same decision, cancelling, and deciding a cancelled request send nothing', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-14');
  env.decide('lena@wiom.in', ['req-14'], 'Approved');
  env.clear();
  env.decide('lena@wiom.in', ['req-14'], 'Approved');
  assertEq(env.calls.length, 0, 'repeat');
  env.submit('amar@wiom.in', 'L', [dayKey(9)], '', 'req-15');
  env.clear();
  env.A.cancelLeave({ email: 'amar@wiom.in', id: 'req-15' });
  assertEq(env.calls.length, 0, 'cancel');
  env.decide('lena@wiom.in', ['req-15'], 'Approved');
  assertEq(env.calls.length, 0, 'cancelled');
});

t('deciding only some days of a multi-day request: the reply lists just those days; the approver message says "Partly decided", then "Approved" once all are', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3), dayKey(4), dayKey(5)], '', 'req-16');
  env.clear();
  env.decide('lena@wiom.in', ['req-16#1'], 'Approved');
  assertTrue(blockText(env.posts()[0]).indexOf('3 days') === -1, 'only the one day');
  assertTrue(blockText(env.updates[0]).indexOf('Partly decided') > -1);
  env.clear();
  env.decide('lena@wiom.in', ['req-16#2', 'req-16#3'], 'Approved');
  assertTrue(blockText(env.updates[0]).indexOf('Approved') > -1 && blockText(env.updates[0]).indexOf('Partly') === -1);
});

t('deciding two requests at once: one reply in each request\'s own thread', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-17');
  env.submit('amar@wiom.in', 'L', [dayKey(8)], '', 'req-18');
  const threads = [1, 2].map((i) => JSON.parse(env.leaveRows()[i][11]).t);
  env.clear();
  env.decide('lena@wiom.in', ['req-17', 'req-18'], 'Approved');
  assertEq(env.posts().map((c) => c.body.thread_ts).sort(), threads.slice().sort());
});

t('a request saved before Slack existed (no thread on its row): the advisor gets a fresh DM with the decision', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-19');
  env.leaveRows()[1][11] = '';
  env.clear();
  env.decide('lena@wiom.in', ['req-19'], 'Approved');
  assertEq(env.posts().map((c) => [c.body.channel, c.body.thread_ts]), [['U_AMAR', undefined]]);
});

// ---------- Slack going wrong ----------
t('Slack completely down (HTTP 503 / unreadable): submit and decide still succeed and are saved', () => {
  const env = makeEnv(on());
  env.httpDown = true;
  const r = env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-20');
  assertEq(r.success, true);
  assertEq(env.leaveRows()[1][8], 'Pending');
  const d = env.decide('lena@wiom.in', ['req-20'], 'Approved');
  assertEq([d.success, env.leaveRows()[1][8]], [true, 'Approved']);
  assertTrue((env.errors || []).length > 0, 'logged, not thrown');
});

t('the advisor is not in Slack: the approver is still told; nothing breaks; the decision later is skipped quietly', () => {
  const env = makeEnv(on({ slackUsers: { 'lena@wiom.in': 'U_LENA' } }));
  const r = env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-21');
  assertEq(r.success, true);
  assertEq(env.posts().map((c) => c.body.channel), ['U_LENA']);
  const ref = JSON.parse(env.leaveRows()[1][11]);
  assertEq([ref.c, ref.t, ref.a.length], ['', '', 1]);
  const d = env.decide('lena@wiom.in', ['req-21'], 'Approved');
  assertEq(d.success, true);
});

t('an approver who is not in Slack does not stop the others', () => {
  const env = makeEnv(on({ approvers: 'ghost@wiom.in, lena@wiom.in' }));
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-22');
  assertEq(env.posts().map((c) => c.body.channel), ['U_AMAR', 'U_LENA']);
});

t('the old thread is gone (channel_not_found): the decision falls back to a fresh DM', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-23');
  const ref = JSON.parse(env.leaveRows()[1][11]);
  env.leaveRows()[1][11] = JSON.stringify({ c: 'D_GONE', t: ref.t, a: [] });
  env.clear();
  env.decide('lena@wiom.in', ['req-23'], 'Approved');
  assertEq(env.posts().map((c) => c.body.channel), ['D_GONE', 'U_AMAR']);
  assertEq(env.posts()[1].body.thread_ts, undefined);
});

t('a Slack call never runs while the sheet lock is held (the lock is released before any message is sent)', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-24');
  env.decide('lena@wiom.in', ['req-24'], 'Approved');
  assertTrue(env.calls.length > 0);
  assertEq(env.lockedDuringCall, false);
});

// ---------- safety ----------
t('text from users is escaped for Slack (no @channel / link injection) and clipped', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '<!channel> & <@U_BOSS> ' + 'x'.repeat(400), 'req-25');
  const txt = blockText(env.posts()[1]);
  assertTrue(txt.indexOf('<!channel>') === -1 && txt.indexOf('<@U_BOSS>') === -1, txt);
  assertTrue(txt.indexOf('&lt;!channel&gt;') > -1 && txt.indexOf('&amp;') > -1);
  assertTrue(txt.indexOf('x'.repeat(350)) === -1, 'long notes are clipped');
});

t('the bot token is never written to the sheet nor returned by any action', () => {
  const env = makeEnv(on());
  const out = [env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-26'), env.decide('lena@wiom.in', ['req-26'], 'Approved'), env.A.getMyLeave({ email: 'amar@wiom.in' }), env.A.getLeaveRequests({ email: 'lena@wiom.in' })];
  assertEq(JSON.stringify(out).indexOf('xoxb'), -1);
  Object.keys(env.sheets).forEach((n) => assertEq(JSON.stringify(env.sheets[n].rows).indexOf('xoxb'), -1, n));
});

t('getMyLeave / getLeaveRequests do not leak Slack ids or thread data to the browser', () => {
  const env = makeEnv(on());
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-27');
  const text = JSON.stringify([env.A.getMyLeave({ email: 'amar@wiom.in' }), env.A.getLeaveRequests({ email: 'lena@wiom.in' })]);
  assertEq([text.indexOf('U_AMAR'), text.indexOf('1700000000'), text.indexOf('slack')], [-1, -1, -1]);
});

t('no Gmail permission is asked for: the manifest has no Gmail service or scopes', () => {
  const m = fs.readFileSync(path.join(__dirname, '..', 'apps-script', 'appsscript.json'), 'utf8');
  assertEq(/gmail|mail\.google/i.test(m), false);
});

// ---------- setup ----------
t('setup: a token that is not xoxb-… or that Slack rejects is refused and NOT saved', () => {
  const env = makeEnv({});
  let msg = '';
  try { env.run('finishSlackSetup_("hello")'); } catch (e) { msg = e.message; }
  assertTrue(/xoxb/.test(msg));
  try { env.run('finishSlackSetup_("xoxb-wrong")'); msg = 'no error'; } catch (e) { msg = e.message; }
  assertTrue(/invalid_auth/.test(msg), msg);
  assertEq(env.props.SLACK_BOT_TOKEN, undefined);
});

t('setup: saves the token privately, adds the two Settings rows (you as the first approver), sends you a test DM; running it twice changes nothing', () => {
  const env = makeEnv({});
  const msg = env.run('finishSlackSetup_("' + TOKEN + '")');
  assertEq(env.props.SLACK_BOT_TOKEN, TOKEN);
  assertTrue(/Wiom/.test(msg) && /test message was sent/.test(msg), msg);
  const settings = env.sheets['Settings'].rows;
  assertEq(settings.slice(1).map((r) => [r[0], r[1]]), [['Leave Slack Notifications', 'On'], ['Leave Approver Emails', 'boss@wiom.in']]);
  assertEq(env.posts().map((c) => c.body.channel), ['U_BOSS']);
  assertEq(env.leaveRows()[0][11], 'Slack Thread (auto)');
  settings[2][1] = 'boss@wiom.in, lena@wiom.in'; // the owner adds a second approver
  env.run('finishSlackSetup_("' + TOKEN + '")');
  assertEq(settings.length, 3, 'no duplicate rows');
  assertEq(settings[2][1], 'boss@wiom.in, lena@wiom.in', 'the owner\'s list is kept');
  assertTrue(msg.indexOf('xoxb') === -1, 'the message shown on screen never echoes the token');
});

t('setup: after it, requests really do notify (end to end)', () => {
  const env = makeEnv({});
  env.run('finishSlackSetup_("' + TOKEN + '")');
  env.clear();
  env.submit('amar@wiom.in', 'L', [dayKey(3)], '', 'req-28');
  assertEq(env.posts().map((c) => c.body.channel), ['U_AMAR', 'U_BOSS']);
});

chain.then(function () { console.log('done'); });
