/**
 * Opening hours as Ilvi sets them on the admin page. Stored in Script Properties as
 * SCHEDULE = { version: 2, weekly: {isoDow: ranges} | null, days: {'YYYY-MM-DD': ranges} }, where a day's
 * ranges replace the weekly default for that date and an empty list closes it.
 */

/** What is stored: weekly is null while Ilvi hasn't changed the defaults in Config.js. */
function getStoredSchedule_() {
  var raw = PropertiesService.getScriptProperties().getProperty('SCHEDULE');
  var stored = raw ? JSON.parse(raw) : {};
  // Upgrade the original full-day setting and the launch-day exception in memory.
  // Only a normal admin save persists v2, so later custom hours always win.
  if (raw && !stored.version) {
    [stored.weekly, stored.days].forEach(function (entries) {
      Object.keys(entries || {}).forEach(function (key) {
        var ranges = entries[key];
        if (ranges.length !== 1 || ranges[0][0] !== '09:30') return;
        var end = ranges[0][1];
        if (end === '20:00' || (key === '2027-02-01' && end === '19:00')) {
          entries[key] = CONFIG.OPEN_DAY_DEFAULT;
        }
      });
    });
  }
  return { weekly: stored.weekly || null, days: stored.days || {} };
}

/** The hours in force. */
function getSchedule_() {
  var stored = getStoredSchedule_();
  return { weekly: stored.weekly || CONFIG.WEEKLY_HOURS, days: stored.days };
}

function saveSchedule_(schedule) {
  var today = PargiSlots.localParts(nowMs()).date;
  var days = {};
  Object.keys(schedule.days || {}).sort().forEach(function (d) {
    if (d >= today) days[d] = schedule.days[d]; // past days are dropped to stay well under 9 KB
  });
  PropertiesService.getScriptProperties().setProperty('SCHEDULE', JSON.stringify({ version: 2, weekly: schedule.weekly, days: days }));
  invalidateAvailability_();
}

var HHMM_RE_ = /^([01]\d|2[0-3]):([0-5]\d)$/;

function toMinutes_(hhmm) {
  var m = HHMM_RE_.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

/** Ranges like [['09:30', '14:00'], ['15:00', '20:00']]: valid, ascending, not overlapping. */
function validRanges_(ranges) {
  if (!Array.isArray(ranges) || ranges.length > 3) return false;
  var prevEnd = -1;
  for (var i = 0; i < ranges.length; i++) {
    var r = ranges[i];
    if (!Array.isArray(r) || r.length !== 2) return false;
    var a = toMinutes_(r[0]), b = toMinutes_(r[1]);
    if (!(a >= 0 && b > a) || a % 5 || b % 5 || a < prevEnd) return false;
    prevEnd = b;
  }
  return true;
}

function validDateKey_(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  return PargiSlots.addDays(d, 0) === d; // rejects 2026-13-01, 2026-02-30
}
