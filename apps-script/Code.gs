/**
 * Team Punch In/Out + Breaks + Team Status — Google Apps Script backend.
 * Bind this script to the team's Google Sheet (Extensions > Apps Script).
 *
 * This is a headless JSON API only — it serves no HTML. The frontend lives
 * on GitHub Pages (../docs) and handles identity itself via Firebase Google
 * Sign-In (restricted to @wiom.in / @i2e1.com). Every request here carries the caller's
 * email as a plain parameter and a shared API key; both are checked against
 * Employee Master server-side. This trades Apps Script's own per-visitor
 * OAuth consent screen (which showed for every new user) for the same
 * key+email model already proven in production by the team's other
 * dashboard (wiom-l2) — not a security downgrade unique to this app.
 *
 * Roster (the admin-maintained planning tab) is read-only from here: it's
 * used to skip the geofence on WFH days, and as the live Status shown
 * before someone punches in (WO / Leave / Holiday / UP = unpaid leave).
 */

const SHEET_EMPLOYEE = 'Employee Master';
const SHEET_SETTINGS = 'Settings';
const SHEET_LOG = 'Daily Attendance Log';
const SHEET_EVENTS = 'Punch Events Log';
const SHEET_ROSTER = 'Roster';
const SHEET_SUMMARY = 'Monthly Summary';
const SHEET_LEAVE = 'Leave Requests';
const GRACE_MINUTES_DEFAULT = 15;

// Shared secret with the static frontend (docs/js/config.js). Not a secret
// in the cryptographic sense — it's visible in client JS, same as wiom-l2's
// API_KEY — it just keeps this URL from being casually crawled/guessed;
// real authorization is the allowed-domain + Employee Master check below.
const API_KEY = 'wiom-pft-roster-2026';
// Wiom's product domain plus i2e1 (the parent company). This is the
// authoritative check — docs/js/config.js has the matching list for the
// client, but this one can't be bypassed by editing anything client-side.
const ALLOWED_DOMAINS = ['wiom.in', 'i2e1.com'];

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- Web app entry point (JSON API) ----------
const ACTIONS = {
  getCurrentUser: function (p) {
    const res = resolveEmployee_(p.email);
    if (res.error) return { error: res.error };
    const settings = getSettings_();
    return { emp: res.emp, isManager: isManager_(res.emp), officeName: settings.officeName, radius: settings.radius };
  },
  checkLocation: function (p) {
    const settings = getSettings_();
    const distance = Math.round(haversineMeters_(Number(p.lat), Number(p.lng), settings.lat, settings.lng));
    return { distance: distance, radius: settings.radius, within: distance <= settings.radius, officeName: settings.officeName };
  },
  getDayState: function (p) {
    const res = resolveEmployee_(p.email);
    if (res.error) return { phase: 'not_started', breakTotals: { LUNCH: 0, TEA: 0, BIO: 0 }, rosterCode: '', requiresGeofence: true };
    const now = new Date();
    const events = getTodayEvents_(res.emp.empId);
    const state = computeDayState_(events);
    const rosterCode = getTodayRosterCodeFor_(res.emp.name, now, res.emp.weeklyOff);
    return Object.assign(serializeState_(state), { rosterCode: rosterCode, requiresGeofence: rosterCode.toUpperCase() !== 'WFH' });
  },
  recordEvent: function (p) {
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      const res = resolveEmployee_(p.email);
      if (res.error) throw new Error(res.error);
      const emp = res.emp;
      const type = p.type;
      const lat = p.lat === '' || p.lat === undefined ? null : Number(p.lat);
      const lng = p.lng === '' || p.lng === undefined ? null : Number(p.lng);
      const now = new Date();
      const eventsLog = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EVENTS);
      // Idempotency key from the browser: one per tap, reused on every retry
      // of that tap. Stored in column K of Punch Events Log.
      const requestId = String(p.requestId || '').slice(0, 64);
      ensureRequestIdHeader_(eventsLog);

      // Advisors mark attendance from a laptop/desktop only (company policy,
      // not a security boundary) — docs/js/app.js already hides the punch UI
      // on a phone/tablet and sends this flag, but that client check alone
      // is skippable, so it's re-checked here too. Like the email param,
      // `device` is self-reported by the caller and not cryptographically
      // provable; this catches the casual case, not a determined spoof.
      if (String(p.device || '').toLowerCase() === 'mobile') {
        eventsLog.appendRow([now, emp.empId, emp.name, emp.email, type, lat, lng, '', '', 'Blocked - mobile device', requestId]);
        throw new Error('Attendance can only be marked from a laptop or desktop browser, not a phone or tablet.');
      }

      const todayEvents = getTodayEvents_(emp.empId);
      const state = computeDayState_(todayEvents);
      const settings = getSettings_();
      const rosterCode = getTodayRosterCodeFor_(emp.name, now, emp.weeklyOff);
      const requiresGeofence = rosterCode.toUpperCase() !== 'WFH';

      // The answer to an earlier attempt of this same tap got lost on the way
      // back (Apps Script's reply path drops or delays responses for a
      // working execution), so the browser is asking again. It already
      // happened — say so instead of rejecting it as a repeat.
      const prior = requestId ? findSuccessByRequestId_(todayEvents, requestId, type) : null;
      if (prior) {
        return { success: true, duplicate: true, time: prior.timestamp.toLocaleTimeString(), state: serializeState_(state), rosterCode: rosterCode, requiresGeofence: requiresGeofence };
      }

      // A refusal carries the current state too, so a screen that has drifted
      // (a tap whose reply never arrived, a second tab) snaps back to the truth
      // from this one reply rather than needing another round trip to find out.
      if (!validTransition_(state.phase, state.breakType, type)) {
        eventsLog.appendRow([now, emp.empId, emp.name, emp.email, type, lat, lng, '', '', 'Blocked - invalid order', requestId]);
        return { success: false, message: transitionErrorMessage_(state, type), state: serializeState_(state), rosterCode: rosterCode, requiresGeofence: requiresGeofence };
      }

      const distance = Math.round(haversineMeters_(lat, lng, settings.lat, settings.lng));
      const within = distance <= settings.radius;

      if (requiresGeofence && !within) {
        eventsLog.appendRow([now, emp.empId, emp.name, emp.email, type, lat, lng, distance, 'No', 'Blocked - outside geofence', requestId]);
        return { success: false, message: 'You are ' + distance + 'm from ' + settings.officeName + ' (allowed: ' + settings.radius + 'm). Move closer and try again.', state: serializeState_(state), rosterCode: rosterCode, requiresGeofence: requiresGeofence };
      }

      eventsLog.appendRow([now, emp.empId, emp.name, emp.email, type, lat, lng, distance, requiresGeofence ? (within ? 'Yes' : 'No') : 'N/A (WFH)', 'Success', requestId]);

      const newState = computeDayState_(todayEvents.concat([{ type: type, timestamp: now }]));
      updateDailySummary_(emp, now, newState, rosterCode, settings);

      return { success: true, time: now.toLocaleTimeString(), distance: distance, state: serializeState_(newState), rosterCode: rosterCode, requiresGeofence: requiresGeofence };
    } catch (err) {
      return { success: false, message: err.message };
    } finally {
      lock.releaseLock();
    }
  },
  // The signed-in person's own leave / half-day requests (newest date first).
  getMyLeave: function (p) {
    const res = resolveEmployee_(p.email);
    if (res.error) throw new Error(res.error);
    const mine = readLeave_()
      .filter(function (r) { return r.email === String(res.emp.email).trim().toLowerCase(); })
      .map(clientLeave_)
      .sort(function (a, b) { return a.date === b.date ? 0 : (a.date < b.date ? 1 : -1); });
    // Only ever THIS caller's own balance: it is looked up by their own name.
    return { requests: mine.slice(0, 100), balance: readAvailableLeaves_(res.emp.name) };
  },
  // Marks one or several days as Leave / Half Day — `dates` is
  // a comma-separated list of YYYY-MM-DD (an older screen sends a single `date`).
  // One Pending row per day. All days are checked first and saved together in one
  // write, so a request is either fully saved or not at all.
  submitLeave: function (p) { return afterLeaveWrite_(submitLeaveCore_(p), notifyLeaveSubmitted_); },
  // Withdraws a request that is still Pending. Safe to repeat.
  cancelLeave: function (p) {
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      const res = resolveEmployee_(p.email);
      if (res.error) throw new Error(res.error);
      const email = String(res.emp.email).trim().toLowerCase();
      const id = String(p.id || '');
      const row = readLeave_().filter(function (r) { return r.id === id && r.email === email; })[0];
      if (!row) throw new Error('That request was not found.');
      if (row.status === 'Cancelled') return { success: true, request: clientLeave_(row) };
      if (row.status !== 'Pending') throw new Error('Only a pending request can be cancelled. Ask your team lead to change one that is already ' + row.status.toLowerCase() + '.');
      const sh = getLeaveSheet_();
      sh.getRange(row.rowNumber, LEAVE_COL.status).setValue('Cancelled');
      sh.getRange(row.rowNumber, LEAVE_COL.decidedBy, 1, 2).setValues([[res.emp.name + ' (self)', new Date()]]);
      return { success: true, request: clientLeave_(Object.assign({}, row, { status: 'Cancelled' })) };
    } catch (err) {
      return { success: false, message: err.message };
    } finally {
      lock.releaseLock();
    }
  },
  // Team leads: every pending request, plus anything dated in the last 30 days or later.
  // Pending first (soonest day first), then the rest newest day first.
  getLeaveRequests: function (p) {
    requireManager_(p.email);
    const tz = Session.getScriptTimeZone();
    const cutoff = Utilities.formatDate(new Date(parseYyyyMmDd_(Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd')).getTime() - LEAVE_DECIDED_WINDOW_DAYS * 86400000), tz, 'yyyy-MM-dd');
    const list = readLeave_()
      .filter(function (r) { return r.status === 'Pending' || r.date >= cutoff; })
      .sort(function (a, b) {
        const ap = a.status === 'Pending', bp = b.status === 'Pending';
        if (ap !== bp) return ap ? -1 : 1;
        if (a.date === b.date) return 0;
        return ap ? (a.date < b.date ? -1 : 1) : (a.date < b.date ? 1 : -1);
      })
      .map(managerLeave_);
    return { requests: list.slice(0, 300) };
  },
  // Approve, reject, or reopen (back to Pending) one request or several at once — `ids` is a
  // comma-separated list (one submitted request is one row per day; an older screen sends a
  // single `id`). Rows the advisor cancelled meanwhile are skipped and counted; everything
  // else is applied in one go. Safe to repeat.
  decideLeave: function (p) { return afterLeaveWrite_(decideLeaveCore_(p), notifyLeaveDecided_); },
  getTeamRoster: function (p) {
    const res = resolveEmployee_(p.email);
    if (res.error) throw new Error(res.error);
    const offset = Number(p.weekOffset || 0);
    const grid = getRosterGrid_();
    const today = new Date();
    const dow = today.getDay();
    const mondayOffset = (dow === 0 ? -6 : 1 - dow) + offset * 7;
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() + mondayOffset);
    const days = dateRangeInfo_(monday, 7);
    const todayKey = formatDdMmmYyyy_(today);
    const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const dateKeys = days.map(function (d) { return d.key; });
    const employees = orderLikeRoster_(listActiveAdvisors_(), grid, dateKeys);
    const logIndex = dailyLogIndexForDates_(dateKeys);

    const approved = approvedLeaveCodes_();
    const rows = rosterCodesForWeek_(grid, employees, dateKeys).map(function (r) {
      return {
        empId: r.empId, name: r.name,
        codes: r.codes.map(function (raw, i) {
          const logRow = logIndex[r.empId + '|' + dateKeys[i]];
          return approved[r.empId + '|' + dateKeys[i]] || shiftDisplayCode_(raw, logRow, days[i].date < todayMidnight) || '—';
        })
      };
    });

    return {
      rangeLabel: formatRangeLabel_(days),
      days: days.map(function (d) {
        return { label: d.weekday + ' ' + d.day + '/' + (d.date.getMonth() + 1), isToday: d.key === todayKey };
      }),
      rows: rows
    };
  },
  getTeamStatus: function (p) {
    requireManager_(p.email);

    const now = new Date();
    const tz = Session.getScriptTimeZone();
    const todayStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd');

    const logSh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
    const logData = logSh.getDataRange().getValues();
    const todayRows = {};
    for (let i = 1; i < logData.length; i++) {
      const r = logData[i];
      if (!r[0]) continue;
      if (Utilities.formatDate(new Date(r[0]), tz, 'yyyy-MM-dd') === todayStr) {
        todayRows[String(r[1])] = r;
      }
    }

    const eventsSh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EVENTS);
    const eventsData = eventsSh.getDataRange().getValues();
    const lastEventAt = {};
    for (let i = 1; i < eventsData.length; i++) {
      const r = eventsData[i];
      if (!r[0] || r[9] !== 'Success') continue;
      const ts = new Date(r[0]);
      if (Utilities.formatDate(ts, tz, 'yyyy-MM-dd') !== todayStr) continue;
      const empId = String(r[1]);
      if (!lastEventAt[empId] || ts > lastEventAt[empId]) lastEventAt[empId] = ts;
    }

    const employees = listActiveAdvisors_();
    const rosterGrid = getRosterGrid_();
    const approved = approvedLeaveCodes_();
    const todayKey = formatDdMmmYyyy_(now);

    const results = employees.map(function (e) {
      const since = lastEventAt[e.empId] ? lastEventAt[e.empId].toISOString() : null;
      const row = todayRows[e.empId];
      if (row) {
        return {
          empId: e.empId, name: e.name, department: e.department,
          punchIn: row[4] instanceof Date ? row[4].toISOString() : (row[4] || null),
          punchOut: row[5] instanceof Date ? row[5].toISOString() : (row[5] || null),
          lunch: row[6] || 0, tea: row[7] || 0, bio: row[8] || 0, totalBreak: row[9] || 0, gross: row[10] || '',
          netHours: row[11] || '', lateBy: row[12] || 0, status: row[13] || '', statusSince: since
        };
      }
      const rosterCode = rosterCodeFromGrid_(rosterGrid, e.name, now, e.weeklyOff);
      return {
        empId: e.empId, name: e.name, department: e.department,
        punchIn: null, punchOut: null, lunch: 0, tea: 0, bio: 0, totalBreak: 0, gross: '',
        netHours: '', lateBy: 0, status: approved[e.empId + '|' + todayKey] || rosterCode || 'Not Started', statusSince: since
      };
    });

    return { employees: results, asOf: now.toISOString() };
  },
  // Manager-only: the Day End Report for one arbitrary past (or today's)
  // date, rather than always "today" like getTeamStatus. No live "since"
  // status here — a finished day just has its final Daily Attendance Log
  // row, or (if nobody punched in) a Roster-derived fallback code.
  getDayEndReport: function (p) {
    requireManager_(p.email);
    const tz = Session.getScriptTimeZone();
    const targetDate = p.date ? parseYyyyMmDd_(p.date) : new Date();
    const targetDayStr = Utilities.formatDate(targetDate, tz, 'yyyy-MM-dd');

    const logSh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
    const logData = logSh.getDataRange().getValues();
    const rowsByEmp = {};
    for (let i = 1; i < logData.length; i++) {
      const r = logData[i];
      if (!r[0]) continue;
      if (Utilities.formatDate(new Date(r[0]), tz, 'yyyy-MM-dd') === targetDayStr) rowsByEmp[String(r[1])] = r;
    }

    const employees = listActiveAdvisors_();
    const rosterGrid = getRosterGrid_();
    const now = new Date();
    const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const isPast = targetDate < todayMidnight;
    const approved = approvedLeaveCodes_();
    const targetKey = formatDdMmmYyyy_(targetDate);

    const results = employees.map(function (e) {
      const row = rowsByEmp[e.empId];
      if (row) {
        return {
          empId: e.empId, name: e.name,
          punchIn: row[4] instanceof Date ? row[4].toISOString() : (row[4] || null),
          punchOut: row[5] instanceof Date ? row[5].toISOString() : (row[5] || null),
          totalBreak: row[9] || 0, gross: row[10] || '', netHours: row[11] || '', status: row[13] || ''
        };
      }
      const raw = rosterCodeFromGrid_(rosterGrid, e.name, targetDate, e.weeklyOff);
      const status = approved[e.empId + '|' + targetKey] || shiftDisplayCode_(raw, null, isPast) || raw || (isPast ? 'Absent' : 'Not Started');
      return { empId: e.empId, name: e.name, punchIn: null, punchOut: null, totalBreak: 0, gross: '', netHours: '', status: status };
    });

    return { date: targetDayStr, employees: results };
  },
  getRecentLog: function (p) {
    requireManager_(p.email);
    const n = Number(p.limit || 30);

    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EVENTS);
    const data = sh.getDataRange().getValues();
    const out = [];
    for (let i = 1; i < data.length; i++) {
      const r = data[i];
      if (!r[0] || r[9] !== 'Success') continue;
      out.push({
        timestamp: new Date(r[0]).toISOString(),
        name: r[2],
        type: r[4],
        label: EVENT_LABEL[r[4]] || r[4]
      });
    }
    out.sort(function (a, b) { return new Date(b.timestamp) - new Date(a.timestamp); });
    return out.slice(0, n);
  }
};

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.key !== API_KEY) return jsonOut_({ error: 'Unauthorized' });
    const handler = ACTIONS[p.action];
    if (!handler) return jsonOut_({ error: 'Unknown action: ' + p.action });
    return jsonOut_(handler(p));
  } catch (err) {
    return jsonOut_({ error: err.message });
  }
}

// ---------- One-time setup ----------
function initializeSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  if (!ss.getSheetByName(SHEET_EMPLOYEE)) {
    const sh = ss.insertSheet(SHEET_EMPLOYEE);
    sh.appendRow(['Emp ID', 'Employee Name', 'Official Email', 'Department', 'Designation',
                  'Shift Start', 'Shift End', 'Weekly Off Day', 'Status']);
    sh.getRange(1, 1, 1, 9).setFontWeight('bold');
    sh.setFrozenRows(1);
  }

  if (!ss.getSheetByName(SHEET_SETTINGS)) {
    const sh = ss.insertSheet(SHEET_SETTINGS);
    sh.appendRow(['Setting', 'Value', 'Notes']);
    sh.appendRow(['Office Name', 'Head Office', 'Shown to employees in the app']);
    sh.appendRow(['Office Latitude', 0, 'REQUIRED before going live.']);
    sh.appendRow(['Office Longitude', 0, 'REQUIRED before going live.']);
    sh.appendRow(['Allowed Radius (meters)', 200, 'Punch/break actions are blocked outside this distance from the office point (skipped entirely on Roster WFH days).']);
    sh.appendRow(['Late Grace Period (minutes)', GRACE_MINUTES_DEFAULT, 'Minutes after shift start before a punch-in counts as Late.']);
    sh.getRange(1, 1, 1, 3).setFontWeight('bold');
  }

  if (!ss.getSheetByName(SHEET_LOG)) {
    const sh = ss.insertSheet(SHEET_LOG);
    sh.appendRow(['Date', 'Emp ID', 'Employee Name', 'Email', 'Punch In', 'Punch Out',
                  'Lunch Break (min)', 'Tea Break (min)', 'Bio Break (min)', 'Total Break (min)',
                  'Gross Hours', 'Net Working Hours', 'Late By (min)', 'Status']);
    sh.getRange(1, 1, 1, 14).setFontWeight('bold');
    sh.setFrozenRows(1);
  }

  if (!ss.getSheetByName(SHEET_EVENTS)) {
    const sh = ss.insertSheet(SHEET_EVENTS);
    sh.appendRow(['Timestamp', 'Emp ID', 'Employee Name', 'Email', 'Event Type', 'Latitude', 'Longitude',
                  'Distance From Office (m)', 'Within Geofence', 'Result', 'Request ID']);
    sh.getRange(1, 1, 1, 11).setFontWeight('bold');
    sh.setFrozenRows(1);
  }

  if (!ss.getSheetByName(SHEET_SUMMARY)) {
    const sh = ss.insertSheet(SHEET_SUMMARY);
    sh.appendRow(['Emp ID', 'Employee Name', 'Present', 'Late', 'Absent (so far this month)',
                  'Net Hours (this month)', 'Avg Hours/Day']);
    sh.getRange(1, 1, 1, 7).setFontWeight('bold');
  }

  getLeaveSheet_();

  SpreadsheetApp.getUi().alert('Setup complete. Fill in Settings (office coordinates) and Employee Master before sharing the app link.');
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Attendance Tool')
    .addItem('Initialize / Repair Sheets', 'initializeSheets')
    .addItem('Refresh Monthly Summary', 'refreshMonthlySummary')
    .addItem('Set up Slack notifications', 'setupSlackNotifications')
    .addToUi();
}

// ---------- Helpers ----------
function getSettings_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SETTINGS);
  const data = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
  const map = {};
  data.forEach(r => map[r[0]] = r[1]);
  return {
    officeName: map['Office Name'] || 'Office',
    lat: Number(map['Office Latitude']),
    lng: Number(map['Office Longitude']),
    radius: Number(map['Allowed Radius (meters)']) || 200,
    grace: Number(map['Late Grace Period (minutes)']) || GRACE_MINUTES_DEFAULT
  };
}

function haversineMeters_(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function findEmployeeByEmail_(email) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EMPLOYEE);
  const data = sh.getDataRange().getValues();
  const headers = data[0];
  const emailCol = headers.indexOf('Official Email');
  const idCol = headers.indexOf('Emp ID');
  const nameCol = headers.indexOf('Employee Name');
  const deptCol = headers.indexOf('Department');
  const designationCol = headers.indexOf('Designation');
  const shiftCol = headers.indexOf('Shift Start');
  const weeklyOffCol = headers.indexOf('Weekly Off Day');
  const statusCol = headers.indexOf('Status');
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][emailCol]).trim().toLowerCase() === String(email).trim().toLowerCase()) {
      return {
        empId: data[i][idCol], name: data[i][nameCol], email: data[i][emailCol],
        department: data[i][deptCol], designation: data[i][designationCol],
        shiftStart: timeCellToString_(data[i][shiftCol]),
        weeklyOff: data[i][weeklyOffCol], status: data[i][statusCol]
      };
    }
  }
  return null;
}

// Manager status comes from the existing Designation column (e.g. "Team
// Leader") rather than a separate Role column — one less thing to keep in
// sync in Employee Master.
function isManager_(emp) {
  return /team\s*lead|manager/i.test(String(emp.designation || ''));
}

function isAllowedDomainEmail_(email) {
  const lower = String(email || '').trim().toLowerCase();
  return ALLOWED_DOMAINS.some(function (d) { return lower.endsWith('@' + d.toLowerCase()); });
}

// Identity now comes from the client (Firebase-authenticated email passed as
// a request param), not Session.getActiveUser() — the deployment runs as
// "Execute as: Me / Anyone" so there's no per-visitor Google account to read
// server-side. Still verified against the allowed domains and Employee
// Master below.
function resolveEmployee_(email) {
  if (!email) return { error: 'Could not detect your signed-in email. Please sign in again.' };
  if (!isAllowedDomainEmail_(email)) {
    return { error: 'Only ' + ALLOWED_DOMAINS.map(function (d) { return '@' + d; }).join(' or ') + ' accounts are allowed.' };
  }
  const emp = findEmployeeByEmail_(email);
  if (!emp) return { error: 'Email ' + email + ' is not registered in Employee Master. Contact your admin.' };
  if (emp.status !== 'Active') return { error: 'Your record is marked "' + emp.status + '". Contact your admin.' };
  return { emp: emp };
}

function requireManager_(email) {
  const res = resolveEmployee_(email);
  if (res.error) throw new Error(res.error);
  if (!isManager_(res.emp)) throw new Error('Only managers can view this.');
  return res.emp;
}

function listActiveEmployees_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EMPLOYEE);
  const data = sh.getDataRange().getValues();
  const headers = data[0];
  const idCol = headers.indexOf('Emp ID');
  const nameCol = headers.indexOf('Employee Name');
  const deptCol = headers.indexOf('Department');
  const designationCol = headers.indexOf('Designation');
  const weeklyOffCol = headers.indexOf('Weekly Off Day');
  const statusCol = headers.indexOf('Status');
  const out = [];
  for (let i = 1; i < data.length; i++) {
    if (!data[i][idCol]) continue;
    if (String(data[i][statusCol] || '').trim().toLowerCase() !== 'active') continue;
    out.push({
      empId: data[i][idCol], name: data[i][nameCol], department: data[i][deptCol],
      designation: data[i][designationCol], weeklyOff: data[i][weeklyOffCol]
    });
  }
  return out;
}

// Team Roster / Team Status / Day End Report / Monthly Summary only track
// advisors actually doing punch/break work — managers never punch in, so
// their row would just be dashes and zeroes everywhere. Filtered out here
// once rather than in every caller.
function listActiveAdvisors_() {
  return listActiveEmployees_().filter(function (e) { return !isManager_(e); });
}

function parseShiftTime_(shiftStart, referenceDate) {
  let h, m;
  if (shiftStart instanceof Date) {
    h = shiftStart.getHours();
    m = shiftStart.getMinutes();
  } else if (typeof shiftStart === 'string' && shiftStart.indexOf(':') > -1) {
    const parts = shiftStart.split(':');
    h = Number(parts[0]);
    m = Number(parts[1]);
  } else {
    return null;
  }
  const d = new Date(referenceDate);
  d.setHours(h, m, 0, 0);
  return d;
}

// Time-formatted Sheets cells read back as real Date objects — stringify
// before anything crosses a serialization boundary.
function timeCellToString_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'HH:mm');
  return v;
}

function labelForBreak_(bt) {
  return bt ? (bt.charAt(0) + bt.slice(1).toLowerCase() + ' Break') : 'break';
}

// ---------- Roster (read-only) ----------
// Roster is a stack of monthly blocks: 2-row header (weekday + "dd/MMM/yyyy"
// date) starting at column K, employee rows below keyed by Name in column B.
// This never writes to Roster — it's the admin-owned planning tab.
function formatDdMmmYyyy_(date) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const dd = String(date.getDate()).padStart(2, '0');
  return dd + '/' + months[date.getMonth()] + '/' + date.getFullYear();
}

// Unlike the Sheets REST API's default FORMATTED_VALUE mode (always
// strings), Apps Script's SpreadsheetApp.getValues() returns real Date
// objects for date-typed cells — and Roster's header dates are genuinely
// typed as dates, not text. Both branches are load-bearing here.
function cellToDateString_(cell) {
  if (cell instanceof Date) return formatDdMmmYyyy_(cell);
  if (typeof cell === 'string') return cell.trim();
  return '';
}

function findTodayColumn_(grid, todayStr) {
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r] || [];
    for (let c = 0; c < row.length; c++) {
      if (cellToDateString_(row[c]) === todayStr) return { headerRow: r, col: c };
    }
  }
  return null;
}

function findEmployeeRow_(grid, headerRow, employeeName) {
  const target = String(employeeName).trim().toLowerCase();
  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const name = row[1];
    if (!name || String(name).trim() === '') break;
    if (String(name).trim().toLowerCase() === 'name') break;
    if (String(name).trim().toLowerCase() === target) return r;
  }
  return null;
}

function getRosterGrid_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ROSTER);
  return sh.getDataRange().getValues();
}

function rosterCodeFromGrid_(grid, employeeName, now, weeklyOffFallback) {
  const todayStr = formatDdMmmYyyy_(now);
  const found = findTodayColumn_(grid, todayStr);
  if (found) {
    const empRow = findEmployeeRow_(grid, found.headerRow, employeeName);
    if (empRow !== null) {
      const code = grid[empRow][found.col];
      if (code) return String(code).trim();
    }
  }
  // Fallback: Roster hasn't been filled in for today yet — use the static
  // weekly-off day from Employee Master so at least WO days aren't blank.
  const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  if (weeklyOffFallback && dayNames[now.getDay()] === weeklyOffFallback) return 'WO';
  return '';
}

function getTodayRosterCodeFor_(employeeName, now, weeklyOffFallback) {
  return rosterCodeFromGrid_(getRosterGrid_(), employeeName, now, weeklyOffFallback);
}

// Looks up one employee's code for an arbitrary date (not just today) — same
// block-scan as rosterCodeFromGrid_, generalized for the weekly/monthly grid
// views below.
function rosterCodeForDate_(grid, employeeName, dateStr) {
  const found = findTodayColumn_(grid, dateStr);
  if (!found) return '';
  const empRow = findEmployeeRow_(grid, found.headerRow, employeeName);
  if (empRow === null) return '';
  const code = grid[empRow][found.col];
  return code ? String(code).trim() : '';
}

// name (lowercased) -> grid row, for the employee rows of the monthly block
// whose date header sits at headerRow. A block ends at the first blank name
// (or the next block's "Name" header).
function blockNameRows_(grid, headerRow) {
  const idx = {};
  for (let r = headerRow + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const name = row[1];
    if (!name || String(name).trim() === '') break;
    if (String(name).trim().toLowerCase() === 'name') break;
    idx[String(name).trim().toLowerCase()] = r;
  }
  return idx;
}

// Each monthly block lists its people in its own order (the admin arranges
// the Roster tab, and that order is what they expect to see), so the Team
// Roster follows the block holding the week's first date that exists in the
// grid. Anyone missing from that block goes after the listed ones, in the
// order they came in; if no date is found at all, nothing is reordered.
function orderLikeRoster_(employees, grid, dateKeys) {
  let position = null;
  for (let i = 0; i < dateKeys.length && !position; i++) {
    const found = findTodayColumn_(grid, dateKeys[i]);
    if (found) position = blockNameRows_(grid, found.headerRow);
  }
  if (!position) return employees;
  return employees
    .map(function (e, i) {
      const r = position[String(e.name).trim().toLowerCase()];
      return { e: e, i: i, r: r === undefined ? Infinity : r };
    })
    .sort(function (a, b) { return a.r === b.r ? a.i - b.i : (a.r < b.r ? -1 : 1); })
    .map(function (x) { return x.e; });
}

// Same result as calling rosterCodeForDate_ once per (employee, day) pair,
// but without redundantly re-scanning the whole grid for every one of
// those calls: a week x team grid is employees.length x days.length
// lookups (e.g. 11 x 7 = 77), and rosterCodeForDate_ alone does a full
// grid scan (findTodayColumn_) plus a block scan (findEmployeeRow_) on
// every single one of them — even though a date's column position doesn't
// depend on which employee we're asking about, and a block's employee ->
// row mapping doesn't depend on which day within that block we're asking
// about. This scans for each date once and indexes each distinct block's
// employee rows once, then every lookup after that is an object property
// read. Went from a plain array.map to this after getTeamRoster started
// timing out server-side once Daily Attendance Log/Roster had real
// months of history behind them.
function rosterCodesForWeek_(grid, employees, dateKeys) {
  const colCache = {};
  function columnFor(dateKey) {
    if (!(dateKey in colCache)) colCache[dateKey] = findTodayColumn_(grid, dateKey);
    return colCache[dateKey];
  }
  const rowIndexCache = {};
  function rowIndexFor(headerRow) {
    if (!(headerRow in rowIndexCache)) rowIndexCache[headerRow] = blockNameRows_(grid, headerRow);
    return rowIndexCache[headerRow];
  }

  return employees.map(function (e) {
    const nameLower = String(e.name).trim().toLowerCase();
    const codes = dateKeys.map(function (dateKey) {
      const found = columnFor(dateKey);
      if (!found) return '';
      const rowIndex = rowIndexFor(found.headerRow);
      const r = rowIndex[nameLower];
      if (r === undefined) return '';
      const code = grid[r][found.col];
      return code ? String(code).trim() : '';
    });
    return { empId: e.empId, name: e.name, codes: codes };
  });
}

const WEEKDAY_ABBR = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dateRangeInfo_(startDate, numDays) {
  const out = [];
  for (let i = 0; i < numDays; i++) {
    const d = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
    out.push({ date: d, key: formatDdMmmYyyy_(d), day: d.getDate(), weekday: WEEKDAY_ABBR[d.getDay()] });
  }
  return out;
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatRangeLabel_(days) {
  const first = days[0].date, last = days[days.length - 1].date;
  return first.getDate() + ' ' + MONTH_ABBR[first.getMonth()] + ' – ' + last.getDate() + ' ' + MONTH_ABBR[last.getMonth()] + ' ' + last.getFullYear();
}

function parseYyyyMmDd_(s) {
  const parts = String(s).split('-');
  return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

// Roster carries actual shift assignments ("10-7" / "11-8", however spaced
// around the dash — the sheet actually has "10 - 7" / "11 - 8") instead of
// a plain P for some employees. The grid should show real attendance, not
// the plan, so a shift code resolves to: P/HD once that day's Daily
// Attendance Log row says whether they cleared 4.5 net working hours
// (still mid-shift, i.e. punched in but no net hours yet -> tentatively
// P), UP if the day is already over and they never punched in at all, or
// — for today/future, where it's simply too early to know — the raw
// shift text unchanged.
const SHIFT_CODE_RE = /^\s*(10\s*-\s*7|11\s*-\s*8)\s*$/;
function shiftDisplayCode_(rawCode, dailyLogRow, isPastDate) {
  const trimmed = String(rawCode || '').trim();
  if (!SHIFT_CODE_RE.test(trimmed)) return trimmed;
  if (dailyLogRow) {
    const netHours = dailyLogRow[11];
    if (netHours === '' || netHours === null || netHours === undefined) return 'P';
    return Number(netHours) < 4.5 ? 'HD' : 'P';
  }
  return isPastDate ? 'UP' : trimmed;
}

// Daily Attendance Log rows for a specific set of "dd/MMM/yyyy" dates,
// indexed by "empId|dateKey" — one sheet read serving a whole week's worth
// of shiftDisplayCode_ lookups instead of one read per cell.
function dailyLogIndexForDates_(dateKeys) {
  const wanted = {};
  dateKeys.forEach(function (k) { wanted[k] = true; });
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  const data = sh.getDataRange().getValues();
  const idx = {};
  for (let i = 1; i < data.length; i++) {
    const r = data[i];
    if (!r[0]) continue;
    const key = formatDdMmmYyyy_(new Date(r[0]));
    if (!wanted[key]) continue;
    idx[String(r[1]) + '|' + key] = r;
  }
  return idx;
}

// ---------- Day-state engine ----------
// Replays today's successful events into: not_started -> working -> on_break -> working -> ... -> completed
function computeDayState_(events) {
  let phase = 'not_started';
  let breakType = null;
  let punchIn = null, punchOut = null;
  const breakStart = { LUNCH: null, TEA: null, BIO: null };
  const breakTotals = { LUNCH: 0, TEA: 0, BIO: 0 };

  events.forEach(function (e) {
    if (e.type === 'PUNCH_IN') { punchIn = e.timestamp; phase = 'working'; }
    else if (e.type === 'PUNCH_OUT') { punchOut = e.timestamp; phase = 'completed'; }
    else if (e.type.indexOf('_START') > -1) {
      const bt = e.type.split('_')[0];
      breakStart[bt] = e.timestamp; phase = 'on_break'; breakType = bt;
    } else if (e.type.indexOf('_END') > -1) {
      const bt = e.type.split('_')[0];
      if (breakStart[bt]) breakTotals[bt] += (e.timestamp - breakStart[bt]) / 60000;
      phase = 'working'; breakType = null;
    }
  });

  return {
    phase: phase, breakType: breakType, punchIn: punchIn, punchOut: punchOut, breakTotals: breakTotals,
    breakStartedAt: phase === 'on_break' ? breakStart[breakType] : null
  };
}

function validTransition_(phase, breakType, type) {
  if (type === 'PUNCH_IN') return phase === 'not_started';
  if (type === 'PUNCH_OUT') return phase === 'working';
  if (type === 'LUNCH_START' || type === 'TEA_START' || type === 'BIO_START') return phase === 'working';
  if (type === 'LUNCH_END') return phase === 'on_break' && breakType === 'LUNCH';
  if (type === 'TEA_END') return phase === 'on_break' && breakType === 'TEA';
  if (type === 'BIO_END') return phase === 'on_break' && breakType === 'BIO';
  return false;
}

function transitionErrorMessage_(state, type) {
  if (type === 'PUNCH_IN') return 'You have already punched in today.';
  if (type === 'PUNCH_OUT') {
    if (state.phase === 'on_break') return 'End your ' + labelForBreak_(state.breakType) + ' before punching out.';
    if (state.phase === 'not_started') return 'You need to punch in first.';
    if (state.phase === 'completed') return 'You have already punched out today.';
  }
  if (type.indexOf('_START') > -1) {
    if (state.phase === 'on_break') return 'You are already on a ' + labelForBreak_(state.breakType) + '. End it before starting another break.';
    if (state.phase === 'not_started') return 'You need to punch in before taking a break.';
    if (state.phase === 'completed') return 'You have already punched out today.';
  }
  if (type.indexOf('_END') > -1) return 'You are not currently on that break.';
  return 'That action is not available right now.';
}

function getTodayEvents_(empId) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_EVENTS);
  const tz = Session.getScriptTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const data = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (!row[0]) continue;
    if (String(row[1]) !== String(empId)) continue;
    if (row[9] !== 'Success') continue;
    const ts = new Date(row[0]);
    if (Utilities.formatDate(ts, tz, 'yyyy-MM-dd') !== today) continue;
    out.push({ type: row[4], timestamp: ts, requestId: row[10] ? String(row[10]) : '' });
  }
  out.sort((a, b) => a.timestamp - b.timestamp);
  return out;
}

// The earlier successful event for this exact tap (same idempotency key AND
// same event type), if any. Only Success rows are ever passed in, so a tap
// that was refused is never mistaken for one that went through.
function findSuccessByRequestId_(events, requestId, type) {
  for (let i = 0; i < events.length; i++) {
    if (events[i].requestId === requestId && events[i].type === type) return events[i];
  }
  return null;
}

// Punch Events Log predates the Request ID column; label it the first time a
// row is written there (cheap — no cell values are read).
const REQUEST_ID_COL = 11;
function ensureRequestIdHeader_(eventsLog) {
  if (eventsLog.getLastColumn() < REQUEST_ID_COL) eventsLog.getRange(1, REQUEST_ID_COL).setValue('Request ID');
}

// Grace-gates lateBy immediately, so it reads the same whether the day is
// still in progress or already punched out (it used to show raw ungated
// minutes-late all day, then silently change once punched out).
function updateDailySummary_(emp, now, state, rosterCode, settings) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_LOG);
  const tz = Session.getScriptTimeZone();
  const todayStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  const data = sh.getDataRange().getValues();
  let row = null;
  for (let i = 1; i < data.length; i++) {
    if (!data[i][0]) continue;
    if (Utilities.formatDate(new Date(data[i][0]), tz, 'yyyy-MM-dd') === todayStr && String(data[i][1]) === String(emp.empId)) {
      row = i + 1;
      break;
    }
  }
  if (!row) {
    sh.appendRow([new Date(todayStr), emp.empId, emp.name, emp.email, '', '', 0, 0, 0, 0, '', '', '', '']);
    row = sh.getLastRow();
  }

  const totalBreak = state.breakTotals.LUNCH + state.breakTotals.TEA + state.breakTotals.BIO;
  let gross = '', net = '', lateBy = 0, status = rosterCode || 'Not Started';

  if (state.punchIn) {
    const shiftStartDate = parseShiftTime_(emp.shiftStart, state.punchIn);
    if (shiftStartDate) {
      const rawLate = Math.max(0, Math.round((state.punchIn - shiftStartDate) / 60000));
      lateBy = rawLate > settings.grace ? rawLate : 0;
    }
    status = 'Working';
  }
  if (state.phase === 'on_break') status = labelForBreak_(state.breakType);
  if (state.punchIn && state.punchOut) {
    gross = Math.round(((state.punchOut - state.punchIn) / 3600000) * 100) / 100;
    net = Math.round((gross - totalBreak / 60) * 100) / 100;
    status = net < 4 ? 'Half Day' : (lateBy > 0 ? 'Late' : 'Present');
  }

  sh.getRange(row, 5, 1, 10).setValues([[
    state.punchIn || '', state.punchOut || '',
    Math.round(state.breakTotals.LUNCH), Math.round(state.breakTotals.TEA), Math.round(state.breakTotals.BIO),
    Math.round(totalBreak), gross, net, lateBy, status
  ]]);
}

// Dates serialized to ISO strings before crossing into the JSON response —
// nested Date objects don't survive JSON.stringify meaningfully otherwise.
function serializeState_(state) {
  return Object.assign({}, state, {
    punchIn: state.punchIn ? state.punchIn.toISOString() : null,
    punchOut: state.punchOut ? state.punchOut.toISOString() : null,
    breakStartedAt: state.breakStartedAt ? state.breakStartedAt.toISOString() : null
  });
}

const EVENT_LABEL = {
  PUNCH_IN: 'Punched In', PUNCH_OUT: 'Punched Out',
  LUNCH_START: 'Started Lunch Break', LUNCH_END: 'Ended Lunch Break',
  TEA_START: 'Started Tea Break', TEA_END: 'Ended Tea Break',
  BIO_START: 'Started Bio Break', BIO_END: 'Ended Bio Break'
};

// ---------- Leave & half-day requests ----------
// One row per request in the "Leave Requests" tab (created on first use). The
// advisor sees and cancels their own; the team lead approves by changing Status.
// What an advisor can ask for.
const LEAVE_TYPES = { L: 'Leave', HD: 'Half Day' };
// No longer offered, but requests already in the sheet still read (and, once approved, still show) as before.
const LEAVE_LEGACY_TYPES = { UP: 'Unpaid Leave', WO: 'Week Off', WFH: 'Work From Home' };
const LEAVE_HEADERS = ['Request ID', 'Submitted At', 'Emp ID', 'Employee Name', 'Email', 'Date', 'Type', 'Note', 'Status', 'Decided By', 'Decided At'];
const LEAVE_STATUSES = ['Pending', 'Approved', 'Rejected', 'Cancelled'];
const LEAVE_COL = { id: 1, submitted: 2, empId: 3, name: 4, email: 5, date: 6, type: 7, note: 8, status: 9, decidedBy: 10, decidedAt: 11 };
// Column 12 (LEAVE_NOTIFY_COL) holds where the request's Slack messages live, written by the app after it sends them.
const LEAVE_PAST_DAYS = 7;
const LEAVE_FUTURE_DAYS = 180;
const LEAVE_MAX_DAYS_PER_REQUEST = 31;

function getLeaveSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_LEAVE);
  if (sh) return sh;
  sh = ss.insertSheet(SHEET_LEAVE);
  sh.appendRow(LEAVE_HEADERS.concat([LEAVE_NOTIFY_HEADER]));
  sh.getRange(1, 1, 1, LEAVE_HEADERS.length + 1).setFontWeight('bold');
  sh.setFrozenRows(1);
  try { // admins pick a status from a list instead of typing one
    sh.getRange(2, LEAVE_COL.status, 1000, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(LEAVE_STATUSES, true).build());
  } catch (e) { /* cosmetic only */ }
  return sh;
}

// Dates are stored as real dates but may also have been typed as text by an admin.
function leaveDateKey_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v || '').trim());
  return m ? m[1] : '';
}
function leaveStatus_(v) {
  const lower = String(v || '').trim().toLowerCase();
  for (let i = 0; i < LEAVE_STATUSES.length; i++) if (LEAVE_STATUSES[i].toLowerCase() === lower) return LEAVE_STATUSES[i];
  return 'Pending';
}
function leaveCodeForLabel_(label) {
  const lower = String(label || '').trim().toLowerCase();
  for (const code in LEAVE_TYPES) if (LEAVE_TYPES[code].toLowerCase() === lower) return code;
  for (const code in LEAVE_LEGACY_TYPES) if (LEAVE_LEGACY_TYPES[code].toLowerCase() === lower) return code;
  return '';
}
function readLeave_() {
  const data = getLeaveSheet_().getDataRange().getValues();
  const out = [];
  for (let i = 1; i < data.length; i++) {
    const r = data[i];
    if (!r[0]) continue;
    out.push({
      rowNumber: i + 1,
      id: String(r[0]),
      submittedAt: r[1] instanceof Date ? r[1].toISOString() : String(r[1] || ''),
      empId: String(r[2]),
      name: String(r[3]),
      email: String(r[4]).trim().toLowerCase(),
      date: leaveDateKey_(r[5]),
      type: String(r[6]),
      code: leaveCodeForLabel_(r[6]),
      note: String(r[7] || ''),
      status: leaveStatus_(r[8]),
      decidedBy: String(r[9] || ''),
      decidedAt: r[10] instanceof Date ? r[10].toISOString() : String(r[10] || ''),
      slack: parseSlackRef_(r[LEAVE_NOTIFY_COL - 1])
    });
  }
  return out;
}
function clientLeave_(r) {
  return { id: r.id, date: r.date, code: r.code, type: r.type, note: r.note, status: r.status, submittedAt: r.submittedAt };
}
// The "Available leaves" block at the top of the Roster tab: team members' names
// across row 1, each one's remaining paid leaves beneath their name in row 2, and
// a period label such as "Q4" to the left of the numbers. `top` is those two rows.
// Returns { available, period } for that one person, or null when they are not
// listed or their cell is empty / not a number (the screen then shows nothing).
function availableLeavesFromTop_(top, employeeName) {
  const names = (top && top[0]) || [], nums = (top && top[1]) || [];
  const want = String(employeeName || '').trim().toLowerCase();
  if (!want) return null;
  let col = -1;
  for (let c = 0; c < names.length; c++) {
    if (String(names[c]).trim().toLowerCase() === want) { col = c; break; }
  }
  if (col < 0) {
    // The sheet may head the column with a first name only ("Amar" for "Amar Singh") —
    // accept that only when exactly one column carries it.
    const first = want.split(/\s+/)[0];
    const hits = [];
    for (let c = 0; c < names.length; c++) if (String(names[c]).trim().toLowerCase() === first) hits.push(c);
    if (hits.length === 1) col = hits[0];
  }
  if (col < 0) return null;
  const raw = nums[col];
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return null;
  const n = Number(String(raw).trim());
  if (!isFinite(n)) return null;
  let period = '';
  for (let c = 0; c < col; c++) {
    const label = String(nums[c] === undefined ? '' : nums[c]).trim();
    if (/^Q[1-4]$/i.test(label)) period = label.toUpperCase();
  }
  return { available: n, period: period };
}

// Reads only those two rows (cheap) and never throws: the leave screen must
// still work if the Roster tab cannot be read.
function readAvailableLeaves_(employeeName) {
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_ROSTER);
    if (!sh || sh.getLastRow() < 2 || sh.getLastColumn() < 1) return null;
    return availableLeavesFromTop_(sh.getRange(1, 1, 2, sh.getLastColumn()).getValues(), employeeName);
  } catch (e) { return null; }
}

// The team lead's view of a request: who asked, and who decided it and when.
function managerLeave_(r) {
  return { id: r.id, empId: r.empId, name: r.name, date: r.date, code: r.code, type: r.type, note: r.note, status: r.status,
           submittedAt: r.submittedAt, decidedBy: r.decidedBy, decidedAt: r.decidedAt };
}

// 'empId|dd/MMM/yyyy' -> roster code for every APPROVED request. The Roster
// grid, Team Status and the Day End Report show it in place of the Roster
// tab's own code (that tab is never written to). Display only: it does not
// touch today's office-range rule, which still follows the Roster tab alone.
function approvedLeaveCodes_() {
  const out = {};
  try {
    readLeave_().forEach(function (r) {
      if (r.status === 'Approved' && r.code && r.date) out[r.empId + '|' + formatDdMmmYyyy_(parseYyyyMmDd_(r.date))] = r.code;
    });
  } catch (e) { /* the views must still render if the leave tab cannot be read */ }
  return out;
}

// ---------- The two leave writes (called through ACTIONS, which then sends the email) ----------
// Marks one or several days as Leave / Half Day — `dates` is a comma-separated list of YYYY-MM-DD
// (an older screen sends a single `date`). One Pending row per day, saved all together or not at all.
function submitLeaveCore_(p) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const res = resolveEmployee_(p.email);
    if (res.error) throw new Error(res.error);
    const emp = res.emp;
    const email = String(emp.email).trim().toLowerCase();
    const code = String(p.type || '').toUpperCase();
    if (!LEAVE_TYPES[code]) throw new Error('Choose what you are marking: Leave or Half Day.');

    const dateKeys = String(p.dates || p.date || '').split(',')
      .map(function (d) { return d.trim(); })
      .filter(function (d, i, all) { return d && all.indexOf(d) === i; })
      .sort();
    if (!dateKeys.length) throw new Error('Pick a valid date.');
    if (dateKeys.length > LEAVE_MAX_DAYS_PER_REQUEST) throw new Error('You can request up to ' + LEAVE_MAX_DAYS_PER_REQUEST + ' days at a time.');
    const many = dateKeys.length > 1;

    const rows = readLeave_();
    const requestId = String(p.requestId || '').slice(0, 64);
    // The reply to an earlier attempt of this same submit got lost: it is already saved.
    const prior = requestId ? rows.filter(function (r) {
      return r.email === email && (r.id === requestId || r.id.indexOf(requestId + '#') === 0);
    }) : [];
    if (prior.length) return { success: true, duplicate: true, requests: prior.map(clientLeave_), request: clientLeave_(prior[0]) };

    const now = new Date();
    const todayKey = Utilities.formatDate(now, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const problems = [];
    dateKeys.forEach(function (dateKey) {
      const lead = many ? dateKey + ': ' : '';
      if (!isRealDateKey_(dateKey)) { problems.push(lead + 'Pick a valid date.'); return; }
      const days = Math.round((parseYyyyMmDd_(dateKey) - parseYyyyMmDd_(todayKey)) / 86400000);
      if (days < -LEAVE_PAST_DAYS) { problems.push(lead + 'You can mark a day up to ' + LEAVE_PAST_DAYS + ' days back. Ask your team lead for anything older.'); return; }
      if (days > LEAVE_FUTURE_DAYS) { problems.push(lead + 'You can mark a day up to ' + LEAVE_FUTURE_DAYS + ' days ahead.'); return; }
      const clash = rows.filter(function (r) {
        return r.email === email && r.date === dateKey && (r.status === 'Pending' || r.status === 'Approved');
      })[0];
      if (clash) problems.push('You already have ' + clash.type + ' on ' + dateKey + ' (' + clash.status + '). Cancel it first to change it.');
    });
    if (problems.length) {
      throw new Error(problems.slice(0, 3).join(' ') + (problems.length > 3 ? ' (and ' + (problems.length - 3) + ' more problem' + (problems.length - 3 > 1 ? 's' : '') + ')' : ''));
    }

    const base = requestId || ('L' + now.getTime().toString(36));
    const note = cleanNote_(p.note);
    const newRows = dateKeys.map(function (dateKey, i) {
      return [many ? base + '#' + (i + 1) : base, now, emp.empId, emp.name, emp.email, parseYyyyMmDd_(dateKey), LEAVE_TYPES[code], note, 'Pending', '', ''];
    });
    const sh = getLeaveSheet_();
    const start = sh.getLastRow() + 1;
    sh.getRange(start, 1, newRows.length, LEAVE_HEADERS.length).setValues(newRows);
    try {
      sh.getRange(start, LEAVE_COL.submitted, newRows.length, 1).setNumberFormat('dd/MMM/yyyy HH:mm');
      sh.getRange(start, LEAVE_COL.date, newRows.length, 1).setNumberFormat('dd/MMM/yyyy');
    } catch (e) { /* cosmetic only */ }
    const saved = newRows.map(function (r, i) {
      return clientLeave_({ id: r[0], date: dateKeys[i], code: code, type: LEAVE_TYPES[code], note: note, status: 'Pending', submittedAt: now.toISOString() });
    });
    return { success: true, requests: saved, request: saved[0],
             _notify: { name: emp.name, email: email, typeLabel: LEAVE_TYPES[code], keys: dateKeys, note: note, ids: newRows.map(function (r) { return r[0]; }) } };
  } catch (err) {
    return { success: false, message: err.message };
  } finally {
    lock.releaseLock();
  }
}

// Approve, reject, or reopen (back to Pending) one request or several at once — `ids` is a comma-separated
// list (one submitted request is one row per day; an older screen sends a single `id`). Rows the advisor
// cancelled meanwhile are skipped and counted; everything else is applied in one go. Safe to repeat.
function decideLeaveCore_(p) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    const res = resolveEmployee_(p.email);
    if (res.error) throw new Error(res.error);
    if (!isManager_(res.emp)) throw new Error('Only team leads can approve or reject leave.');
    const decision = String(p.decision || '');
    if (LEAVE_DECISIONS.indexOf(decision) < 0) throw new Error('Choose Approve, Reject or Reopen.');

    const wanted = String(p.ids || p.id || '').split(',')
      .map(function (x) { return x.trim(); })
      .filter(function (x, i, all) { return x && all.indexOf(x) === i; });
    if (!wanted.length) throw new Error('That request was not found.');
    if (wanted.length > LEAVE_MAX_DAYS_PER_REQUEST * 4) throw new Error('That is too many requests to decide at once.');

    const all = readLeave_();
    const found = wanted.map(function (id) { return all.filter(function (r) { return r.id === id; })[0]; }).filter(Boolean);
    if (!found.length) throw new Error('That request was not found.');
    const me = String(res.emp.email).trim().toLowerCase();
    if (found.some(function (r) { return r.email === me; })) throw new Error('You can\u2019t decide your own request. Ask another team lead.');

    const todo = found.filter(function (r) { return r.status !== 'Cancelled' && r.status !== decision; });
    const already = found.filter(function (r) { return r.status === decision; });
    const cancelled = found.filter(function (r) { return r.status === 'Cancelled'; });
    if (!todo.length && !already.length) throw new Error('The advisor cancelled this request, so there is nothing to decide.');

    const now = new Date();
    const reopened = decision === 'Pending';
    const by = reopened ? '' : res.emp.name;
    const at = reopened ? '' : now;
    const sh = getLeaveSheet_();
    // One write per run of neighbouring sheet rows (a submitted request is saved as one block).
    todo.sort(function (x, y) { return x.rowNumber - y.rowNumber; });
    for (let i = 0; i < todo.length;) {
      let j = i;
      while (j + 1 < todo.length && todo[j + 1].rowNumber === todo[j].rowNumber + 1) j++;
      const n = j - i + 1;
      const first = todo[i].rowNumber;
      sh.getRange(first, LEAVE_COL.status, n, 1).setValues(todo.slice(i, j + 1).map(function () { return [decision]; }));
      sh.getRange(first, LEAVE_COL.decidedBy, n, 2).setValues(todo.slice(i, j + 1).map(function () { return [by, at]; }));
      i = j + 1;
    }
    const updated = todo.map(function (r) {
      return Object.assign({}, r, { status: decision, decidedBy: by, decidedAt: reopened ? '' : now.toISOString() });
    }).concat(already);
    updated.sort(function (x, y) { return x.date < y.date ? -1 : x.date > y.date ? 1 : 0; });
    const out = { success: true, requests: updated.map(managerLeave_), request: managerLeave_(updated[0]), changed: todo.length, skipped: cancelled.length };
    if (todo.length) {
      // Each affected request as a whole after this change (the approvers' Slack messages show its overall state).
      const after = {};
      all.forEach(function (r) { after[r.id] = r.status; });
      todo.forEach(function (r) { after[r.id] = decision; });
      const baseOf = function (id) { return String(id).split('#')[0]; };
      const seen = {};
      const requests = [];
      todo.forEach(function (r) {
        const key = r.email + '|' + baseOf(r.id);
        if (seen[key]) return;
        seen[key] = true;
        const sib = all.filter(function (x) { return x.email === r.email && baseOf(x.id) === baseOf(r.id) && after[x.id] !== 'Cancelled'; });
        requests.push({ ref: r.slack, name: r.name, typeLabel: r.type, note: r.note,
                        keys: sib.map(function (x) { return x.date; }), states: sib.map(function (x) { return after[x.id]; }) });
      });
      out._notify = { decision: decision, by: res.emp.name, requests: requests,
                      rows: todo.map(function (r) { return { email: r.email, name: r.name, date: r.date, type: r.type, note: r.note, ref: r.slack }; }) };
    }
    return out;
  } catch (err) {
    return { success: false, message: err.message };
  } finally {
    lock.releaseLock();
  }
}

// ---------- Leave notifications on Slack ----------
// A Slack app ("PFT Attendance" bot) sends direct messages; people are found by
// their official email address. Three messages per request:
//   1. the advisor  — "Request raised", when they submit. This DM starts a thread;
//   2. each approver — "Approval needed" (the people listed in Settings > "Leave
//      Approver Emails"), with a button that opens the dashboard;
//   3. the advisor again — "Approved" / "Rejected", posted as a REPLY in the thread
//      from 1. The approvers' messages from 2 are edited to show the decision too,
//      so a decided request never looks pending in Slack.
// Where each message lives (channel + timestamp) is kept in column 12 of the
// request's rows in the "Leave Requests" tab.
// Slack is a courtesy on top of the app: it runs after the request is saved and
// the lock is released, and a failure is logged and ignored — it can never make a
// request, a decision or a page load fail. It is on only when the Settings row
// "Leave Slack Notifications" says On AND the bot token is saved (the sheet menu
// Attendance Tool > "Set up Slack notifications" does both). The token lives in
// the script's private properties, never in the code or the sheet.
const DASHBOARD_URL = 'https://manassibal-prog.github.io/pft-attendance-dashboard/';
const SLACK_TOKEN_KEY = 'SLACK_BOT_TOKEN';
const SLACK_SETTING_ON = 'Leave Slack Notifications';
const SLACK_SETTING_APPROVERS = 'Leave Approver Emails';
const LEAVE_NOTIFY_HEADER = 'Slack Thread (auto)';
const LEAVE_NOTIFY_COL = 12;

function readSettingMap_() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SETTINGS);
  const map = {};
  if (!sh || sh.getLastRow() < 2) return map;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) {
    const k = String(r[0] || '').trim().toLowerCase();
    if (k) map[k] = r[1];
  });
  return map;
}

// "a@x.com, b@y.com; c@z.com" -> valid, lower-cased, de-duplicated addresses.
function splitEmails_(v) {
  const seen = {}, out = [];
  String(v == null ? '' : v).split(/[,;\s]+/).forEach(function (x) {
    const e = x.trim().toLowerCase();
    if (/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(e) && !seen[e]) { seen[e] = true; out.push(e); }
  });
  return out;
}

function slackToken_() {
  try { return PropertiesService.getScriptProperties().getProperty(SLACK_TOKEN_KEY) || ''; } catch (e) { return ''; }
}
function leaveNotifyConfig_() {
  if (!slackToken_()) return { enabled: false, approvers: [] }; // nothing to read from Settings until Slack is connected
  const m = readSettingMap_();
  const sw = String(m[SLACK_SETTING_ON.toLowerCase()] === undefined ? '' : m[SLACK_SETTING_ON.toLowerCase()]).trim().toLowerCase();
  return {
    enabled: (sw === 'on' || sw === 'yes' || sw === 'true') && !!slackToken_(),
    approvers: splitEmails_(m[SLACK_SETTING_APPROVERS.toLowerCase()])
  };
}

// Where one request's Slack messages live: { c, t } = the advisor's DM channel + thread timestamp,
// a = [[channel, ts], …] = the approvers' messages. Either half may be missing.
function parseSlackRef_(v) {
  try {
    const o = JSON.parse(String(v || ''));
    if (!o || typeof o !== 'object') return null;
    const ref = { c: '', t: '', a: [] };
    if (o.c && o.t) { ref.c = String(o.c); ref.t = String(o.t); }
    if (Array.isArray(o.a)) o.a.forEach(function (x) { if (Array.isArray(x) && x[0] && x[1]) ref.a.push([String(x[0]), String(x[1])]); });
    return (ref.t || ref.a.length) ? ref : null;
  } catch (e) { return null; }
}

// ----- wording -----
function noteDay_(key) {
  const d = parseYyyyMmDd_(key);
  return WEEKDAY_ABBR[d.getDay()] + ' ' + d.getDate() + ' ' + MONTH_ABBR[d.getMonth()] + ' ' + d.getFullYear();
}
// Runs of consecutive days, so 3 booked days read "Tue 3 Nov 2026 to Thu 5 Nov 2026 (3 days)".
function noteDaysText_(keys) {
  const runs = [];
  keys.slice().sort().forEach(function (k) {
    const last = runs[runs.length - 1];
    if (last && Math.round((parseYyyyMmDd_(k) - parseYyyyMmDd_(last.to)) / 86400000) === 1) last.to = k;
    else runs.push({ from: k, to: k });
  });
  const text = runs.map(function (r) { return r.from === r.to ? noteDay_(r.from) : noteDay_(r.from) + ' to ' + noteDay_(r.to); }).join('; ');
  return text + (keys.length > 1 ? ' (' + keys.length + ' days)' : '');
}
function noteClean_(s, n) {
  const v = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return n && v.length > n ? v.slice(0, n - 1) + '…' : v;
}
function noteFirstName_(name) { return noteClean_(name).split(' ')[0] || 'there'; }
// Slack's own escaping: these three characters would otherwise turn text into links / @-mentions.
function slackEsc_(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// o: { headline, intro?, rows:[[label,value]], button?:[label,url] } -> Block Kit blocks
function slackBlocks_(o) {
  const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: o.headline + (o.intro ? '\n' + slackEsc_(o.intro) : '') } }];
  if (o.rows && o.rows.length) {
    blocks.push({ type: 'section', fields: o.rows.slice(0, 10).map(function (r) {
      return { type: 'mrkdwn', text: '*' + r[0] + '*\n' + slackEsc_(noteClean_(r[1], 300)) };
    }) });
  }
  if (o.button) blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: o.button[0] }, url: o.button[1] }] });
  return blocks;
}

// ----- talking to Slack -----
// form = true for methods that only read (Slack wants those form-encoded, not JSON).
function slackCall_(method, body, form, tokenOverride) {
  const token = tokenOverride || slackToken_();
  if (!token) throw new Error('Slack is not set up (no bot token saved).');
  const opts = { method: 'post', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true };
  if (form) opts.payload = body;
  else { opts.contentType = 'application/json; charset=utf-8'; opts.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch('https://slack.com/api/' + method, opts);
  let data;
  try { data = JSON.parse(res.getContentText()); } catch (e) { throw new Error('Slack ' + method + ': unreadable reply (HTTP ' + res.getResponseCode() + ')'); }
  if (!data || !data.ok) throw new Error('Slack ' + method + ': ' + ((data && data.error) || 'failed'));
  return data;
}

// Official email -> Slack user id (remembered for 6 hours).
function slackUserId_(email) {
  let cache = null;
  try { cache = typeof CacheService !== 'undefined' ? CacheService.getScriptCache() : null; } catch (e) { cache = null; }
  const key = 'slack-uid:' + email;
  try { const hit = cache && cache.get(key); if (hit) return hit; } catch (e) { /* no cache */ }
  const data = slackCall_('users.lookupByEmail', { email: email }, true);
  const id = data.user && data.user.id;
  if (!id) throw new Error('Slack has no user for ' + email);
  try { if (cache) cache.put(key, id, 21600); } catch (e) { /* no cache */ }
  return id;
}

// Direct message to a person (by email) or a reply in a thread (by channel + ts). -> { c, ts }
function slackSend_(target, text, blocks) {
  const body = { text: text, blocks: blocks, unfurl_links: false, unfurl_media: false };
  if (target.thread) { body.channel = target.thread.c; body.thread_ts = target.thread.t; }
  else body.channel = slackUserId_(target.email);
  const data = slackCall_('chat.postMessage', body);
  return { c: data.channel, ts: data.ts };
}

function saveSlackRef_(ids, ref) {
  const sh = getLeaveSheet_();
  if (!sh.getRange(1, LEAVE_NOTIFY_COL).getValue()) {
    sh.getRange(1, LEAVE_NOTIFY_COL).setValue(LEAVE_NOTIFY_HEADER);
    try { sh.getRange(1, LEAVE_NOTIFY_COL).setFontWeight('bold'); } catch (e) { /* cosmetic only */ }
  }
  const json = JSON.stringify(ref);
  const rows = readLeave_().filter(function (r) { return ids.indexOf(r.id) > -1; }).map(function (r) { return r.rowNumber; }).sort(function (a, b) { return a - b; });
  for (let i = 0; i < rows.length;) {
    let j = i;
    while (j + 1 < rows.length && rows[j + 1] === rows[j] + 1) j++;
    const n = j - i + 1;
    const col = [];
    for (let k = 0; k < n; k++) col.push([json]);
    sh.getRange(rows[i], LEAVE_NOTIFY_COL, n, 1).setValues(col);
    i = j + 1;
  }
}

// The approvers' message for a request, in whatever state it is now.
// info: { name, typeLabel, keys[], note, balance? }; state: 'Pending' | 'Approved' | 'Rejected' | 'Mixed'
function approvalMessage_(info, state, by) {
  const rows = [['Advisor', info.name], [info.keys.length > 1 ? 'Days' : 'Day', noteDaysText_(info.keys)], ['Type', info.typeLabel]];
  if (info.note) rows.push(['Note', info.note]);
  if (info.balance) rows.push(['Paid leaves available', info.balance.available + (info.balance.period ? ' (' + info.balance.period + ')' : '')]);
  let headline, text, button = ['Review in the dashboard', DASHBOARD_URL];
  if (state === 'Approved' || state === 'Rejected') {
    const ok = state === 'Approved';
    headline = (ok ? ':white_check_mark: *Approved*' : ':x: *Rejected*') + ' by ' + slackEsc_(noteClean_(by));
    text = state + ' by ' + noteClean_(by) + ': ' + info.name + ' - ' + info.typeLabel;
    button = null;
  } else if (state === 'Mixed') {
    headline = ':hourglass_flowing_sand: *Partly decided*';
    text = 'Partly decided: ' + info.name + ' - ' + info.typeLabel;
  } else {
    headline = ':bell: *Approval needed*';
    text = 'Approval needed: ' + info.name + ' - ' + info.typeLabel + ' on ' + noteDaysText_(info.keys);
  }
  return { text: text, blocks: slackBlocks_({ headline: headline, intro: state === 'Pending' ? info.name + ' has raised a ' + info.typeLabel.toLowerCase() + ' request. Open the dashboard to approve or reject it.' : '', rows: rows, button: button }) };
}

// ----- 1 + 2: a request was submitted -----
// job: { name, email, typeLabel, keys[], note, ids[] }
function notifyLeaveSubmitted_(job) {
  const cfg = leaveNotifyConfig_();
  if (!cfg.enabled) return;
  const days = noteDaysText_(job.keys);
  const ref = { c: '', t: '', a: [] };
  const advisor = splitEmails_(job.email)[0];

  if (advisor) {
    try {
      const rows = [['Type', job.typeLabel], [job.keys.length > 1 ? 'Days' : 'Day', days]];
      if (job.note) rows.push(['Note', job.note]);
      rows.push(['Status', 'Pending approval']);
      const sent = slackSend_({ email: advisor }, 'Request raised: ' + job.typeLabel + ' on ' + days, slackBlocks_({
        headline: ':hourglass_flowing_sand: *Request raised*',
        intro: 'Hi ' + noteFirstName_(job.name) + ', your request has been sent to your team lead for approval. You will get the decision in this thread.',
        rows: rows, button: ['Open the dashboard', DASHBOARD_URL] }));
      ref.c = sent.c; ref.t = sent.ts;
    } catch (e) { console.error('Slack message to the advisor failed: ' + e.message); }
  }

  let balance = null;
  try { balance = readAvailableLeaves_(job.name); } catch (e) { /* optional */ }
  const msg = approvalMessage_({ name: job.name, typeLabel: job.typeLabel, keys: job.keys, note: job.note, balance: balance }, 'Pending', '');
  cfg.approvers.filter(function (a) { return a !== advisor; }).forEach(function (email) {
    try {
      const sent = slackSend_({ email: email }, msg.text, msg.blocks);
      ref.a.push([sent.c, sent.ts]);
    } catch (e) { console.error('Slack message to approver ' + email + ' failed: ' + e.message); }
  });

  if (ref.t || ref.a.length) {
    try { saveSlackRef_(job.ids, ref); } catch (e) { console.error('Could not save the Slack thread: ' + e.message); }
  }
}

// ----- 3: a team lead decided (or reopened) -----
// job: { decision, by, rows: [{ email, name, date, type, note, ref }]   // the days that just changed
//        requests: [{ ref, name, typeLabel, note, keys[], states[] }] } // each affected request as a whole, after the change
function notifyLeaveDecided_(job) {
  const cfg = leaveNotifyConfig_();
  if (!cfg.enabled) return;

  // The advisor: one reply per request thread (rows saved before Slack existed have no thread: one fresh DM per advisor).
  if (job.decision === 'Approved' || job.decision === 'Rejected') {
    const groups = {}, order = [];
    job.rows.forEach(function (r) {
      const key = r.ref && r.ref.t ? 'T:' + r.ref.c + ':' + r.ref.t : 'E:' + r.email;
      if (!groups[key]) { groups[key] = []; order.push(key); }
      groups[key].push(r);
    });
    order.forEach(function (key) {
      try {
        const rows = groups[key];
        const byType = {}, types = [];
        rows.forEach(function (r) { if (!byType[r.type]) { byType[r.type] = []; types.push(r.type); } byType[r.type].push(r.date); });
        const detail = types.map(function (t) { return [t, noteDaysText_(byType[t])]; });
        const notes = rows.map(function (r) { return noteClean_(r.note, 200); }).filter(function (n, i, all) { return n && all.indexOf(n) === i; });
        if (notes.length) detail.push(['Note', notes.join(' / ')]);
        const ok = job.decision === 'Approved';
        const text = job.decision + ' by ' + noteClean_(job.by) + ': ' + types.join(' + ') + ' on ' + noteDaysText_(rows.map(function (r) { return r.date; }));
        const blocks = slackBlocks_({
          headline: (ok ? ':white_check_mark: *Approved*' : ':x: *Rejected*') + ' by ' + slackEsc_(noteClean_(job.by)),
          intro: 'Hi ' + noteFirstName_(rows[0].name) + ', your request has been ' + (ok ? 'approved.' : 'rejected. If you have questions, please talk to your team lead.'),
          rows: detail, button: ['Open the dashboard', DASHBOARD_URL] });
        const thread = rows[0].ref && rows[0].ref.t ? { c: rows[0].ref.c, t: rows[0].ref.t } : null;
        if (thread) {
          try { slackSend_({ thread: thread }, text, blocks); return; }
          catch (e) { console.error('Slack thread reply failed, sending a new message instead: ' + e.message); }
        }
        const to = splitEmails_(rows[0].email)[0];
        if (to) slackSend_({ email: to }, text, blocks);
      } catch (e) { console.error('Slack decision message failed: ' + e.message); }
    });
  }

  // The approvers' messages: show the request's state as a whole (also when it is reopened).
  (job.requests || []).forEach(function (rq) {
    if (!rq.ref || !rq.ref.a.length) return;
    const distinct = rq.states.filter(function (s, i, all) { return all.indexOf(s) === i; });
    const state = distinct.length === 1 ? distinct[0] : 'Mixed';
    const msg = approvalMessage_({ name: rq.name, typeLabel: rq.typeLabel, keys: rq.keys, note: rq.note }, state, job.by);
    rq.ref.a.forEach(function (pair) {
      try { slackCall_('chat.update', { channel: pair[0], ts: pair[1], text: msg.text, blocks: msg.blocks }); }
      catch (e) { console.error('Could not update an approver message: ' + e.message); }
    });
  });
}

// Runs a core action, then (lock released, answer ready) sends whatever notification it asked for.
function afterLeaveWrite_(out, send) {
  const job = out && out._notify;
  if (out) delete out._notify;
  if (job && out.success) {
    try { send(job); } catch (e) { console.error('Leave notification failed: ' + e.message); }
  }
  return out;
}

// Attendance Tool > "Set up Slack notifications": run once by whoever owns the script.
function setupSlackNotifications() {
  const ui = SpreadsheetApp.getUi();
  const have = slackToken_();
  const ask = ui.prompt('Slack bot token',
    'Paste the "Bot User OAuth Token" of the PFT Attendance Slack app (it starts with xoxb-).' + (have ? '\n\nA token is already saved. Leave this empty to keep it and just re-run the checks.' : ''),
    ui.ButtonSet.OK_CANCEL);
  if (ask.getSelectedButton() !== ui.Button.OK) return;
  const typed = String(ask.getResponseText() || '').trim();
  let msg;
  try { msg = finishSlackSetup_(typed || have); } catch (e) { msg = 'Setup stopped: ' + e.message; }
  ui.alert(msg);
}

// token -> checks it, saves it, adds the two Settings rows, DMs the owner a test. Returns the message to show.
function finishSlackSetup_(token) {
  token = String(token || '').trim();
  if (!/^xoxb-[A-Za-z0-9-]+$/.test(token)) throw new Error('That does not look like a bot token. It should start with xoxb-.');
  const auth = slackCall_('auth.test', {}, false, token);
  PropertiesService.getScriptProperties().setProperty(SLACK_TOKEN_KEY, token);

  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_SETTINGS);
  if (!sh) throw new Error('The Settings tab is missing. Run "Initialize / Repair Sheets" first.');
  let me = '';
  try { me = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e) { /* not available */ }
  const present = readSettingMap_();
  const add = [];
  if (present[SLACK_SETTING_ON.toLowerCase()] === undefined) add.push([SLACK_SETTING_ON, 'On', 'On = Slack messages for leave requests (advisor "Request raised" and the decision, approvers "Approval needed"). Off = none.']);
  if (present[SLACK_SETTING_APPROVERS.toLowerCase()] === undefined) add.push([SLACK_SETTING_APPROVERS, me, 'Who gets the "Approval needed" Slack message for each new leave request. Official email addresses, separated by commas.']);
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 3).setValues(add);
  const leave = getLeaveSheet_();
  if (!leave.getRange(1, LEAVE_NOTIFY_COL).getValue()) leave.getRange(1, LEAVE_NOTIFY_COL).setValue(LEAVE_NOTIFY_HEADER);

  let test = 'No test message was sent (could not tell which email is yours).';
  if (me) {
    try {
      slackSend_({ email: me }, 'Slack notifications are set up', slackBlocks_({ headline: ':white_check_mark: *Slack notifications are set up*',
        intro: 'Advisors will now get "Request raised" and the decision in one thread, and the approvers listed in Settings will get "Approval needed".',
        rows: [['Workspace', auth.team || ''], ['Approvers', leaveNotifyConfig_().approvers.join(', ') || '(none listed in Settings)']] }));
      test = 'A test message was sent to you on Slack.';
    } catch (e) { test = 'The token works, but the test message to ' + me + ' failed (' + e.message + '). Check that your Slack email matches.'; }
  }
  return 'Done. Connected to Slack workspace "' + (auth.team || '?') + '". ' + test + ' Settings has the "' + SLACK_SETTING_ON + '" and "' + SLACK_SETTING_APPROVERS + '" rows.';
}

const LEAVE_DECISIONS = ['Approved', 'Rejected', 'Pending'];
const LEAVE_DECIDED_WINDOW_DAYS = 30;

function isRealDateKey_(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key));
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}
// One line, capped, and never readable as a formula (=, +, -, @ at the start).
function cleanNote_(v) {
  let t = String(v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
  if (/^[=+\-@]/.test(t)) t = "'" + t;
  return t;
}

// ---------- Monthly Summary ----------
function countWorkingDaysSoFar_(weeklyOffName, refDate) {
  const dayMap = { Sunday: 0, Monday: 1, Tuesday: 2, Wednesday: 3, Thursday: 4, Friday: 5, Saturday: 6 };
  const offNum = dayMap[weeklyOffName];
  const year = refDate.getFullYear();
  const month = refDate.getMonth();
  const today = new Date();
  const lastDay = (today.getFullYear() === year && today.getMonth() === month)
    ? today.getDate()
    : new Date(year, month + 1, 0).getDate();
  let count = 0;
  for (let d = 1; d <= lastDay; d++) {
    const dt = new Date(year, month, d);
    if (dt > today) break;
    if (dt.getDay() !== offNum) count++;
  }
  return count;
}

function refreshMonthlySummary() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const logSh = ss.getSheetByName(SHEET_LOG);
  const sumSh = ss.getSheetByName(SHEET_SUMMARY);

  const employees = listActiveAdvisors_();
  const now = new Date();
  const tz = Session.getScriptTimeZone();
  const monthKey = Utilities.formatDate(now, tz, 'yyyy-MM');

  const logData = logSh.getDataRange().getValues();
  const stats = {};
  for (let i = 1; i < logData.length; i++) {
    const row = logData[i];
    const date = row[0];
    if (!date) continue;
    if (Utilities.formatDate(new Date(date), tz, 'yyyy-MM') !== monthKey) continue;
    const empId = row[1];
    const netHours = row[11] || 0;
    const status = row[13];
    if (!stats[empId]) stats[empId] = { present: 0, late: 0, halfDay: 0, hours: 0, days: 0 };
    if (status === 'Present') stats[empId].present++;
    if (status === 'Late') stats[empId].late++;
    if (status === 'Half Day') stats[empId].halfDay++;
    if (netHours) { stats[empId].hours += netHours; stats[empId].days++; }
  }

  const lastRow = sumSh.getLastRow();
  if (lastRow > 1) sumSh.getRange(2, 1, lastRow - 1, 7).clearContent();

  const out = employees.map(function (e) {
    const s = stats[e.empId] || { present: 0, late: 0, halfDay: 0, hours: 0, days: 0 };
    const presentTotal = s.present + s.late + s.halfDay;
    const workingDays = countWorkingDaysSoFar_(e.weeklyOff, now);
    const absent = Math.max(0, workingDays - presentTotal);
    const avg = s.days ? Math.round((s.hours / s.days) * 100) / 100 : 0;
    return [e.empId, e.name, presentTotal, s.late, absent, Math.round(s.hours * 100) / 100, avg];
  });
  if (out.length) sumSh.getRange(2, 1, out.length, 7).setValues(out);

  SpreadsheetApp.getUi().alert('Monthly Summary refreshed for ' + monthKey + '.');
}
