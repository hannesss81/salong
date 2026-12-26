/*
 * Pargi Ilustuudio booking page.
 * Services come from /pricing.json; opening windows and busy times from the booking API
 * (Google Apps Script). Start times are computed here with the shared slot engine (slots.js)
 * and re-checked by the server when the customer confirms.
 */
(function () {
  'use strict';

  var S = window.PargiSlots;
  var cfg = window.PARGI_BOOKING || {};
  var LOCAL = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  var API = cfg.apiUrl || (LOCAL ? '/api' : '');
  var trial = new URLSearchParams(location.hash.slice(1)).get('proov') || '';
  if (!/^[A-Za-z0-9_-]{24,64}$/.test(trial)) trial = '';

  var MONTHS = ['jaanuar', 'veebruar', 'märts', 'aprill', 'mai', 'juuni', 'juuli', 'august', 'september', 'oktoober', 'november', 'detsember'];
  var WEEKDAYS = ['', 'esmaspäev', 'teisipäev', 'kolmapäev', 'neljapäev', 'reede', 'laupäev', 'pühapäev'];
  var WD_SHORT = ['E', 'T', 'K', 'N', 'R', 'L', 'P'];
  var PHONE = '5569 7525';

  var state = {
    services: [],
    byId: {},
    availability: null,
    availabilityPromise: null,
    selectedIds: [],
    service: null, // combined visit for the calendar and summaries
    date: null,
    startMs: null,
    month: null, // 'YYYY-MM'
    booking: null,
    requestId: null,     // one per chosen time; retries reuse it so the server never books twice
    pendingStatus: null, // message to show after a history.back()
  };
  var AVAILABILITY_MAX_AGE_MS = 2 * 60 * 1000;

  function newRequestId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  // ---------- helpers ----------

  function $(id) { return document.getElementById(id); }

  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'class') n.className = attrs[k];
      else if (k.slice(0, 2) === 'on') n.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== false && attrs[k] != null) n.setAttribute(k, attrs[k] === true ? '' : attrs[k]);
    });
    (children || []).forEach(function (c) { if (c != null) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }

  function price(v) {
    return new Intl.NumberFormat('et-EE', { style: 'currency', currency: 'EUR', minimumFractionDigits: 0 }).format(v);
  }

  function duration(min) {
    var h = Math.floor(min / 60), m = min % 60;
    return (h ? h + ' h' : '') + (h && m ? ' ' : '') + (m ? m + ' min' : '');
  }

  function dayLabel(dateKey) {
    var p = S.localParts(S.localToUtc(dateKey, '12:00'));
    var d = dateKey.split('-');
    return WEEKDAYS[p.isoDow] + ', ' + Number(d[2]) + '. ' + MONTHS[Number(d[1]) - 1];
  }

  function relativeDay(dateKey) {
    var today = S.localParts(Date.now()).date;
    if (dateKey === today) return 'täna';
    if (dateKey === S.addDays(today, 1)) return 'homme';
    return '';
  }

  function timeOf(ms) { return S.localParts(ms).time; }

  function status(msg, kind) {
    var s = $('bk-status');
    s.textContent = msg || '';
    s.className = 'bk-status' + (msg ? ' is-' + (kind || 'info') : '');
  }

  function api(method, params) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl && setTimeout(function () { ctrl.abort(); }, 60000);
    var req = method === 'GET'
      ? fetch(API + (API.indexOf('?') === -1 ? '?' : '&') + new URLSearchParams(params).toString(), { signal: ctrl && ctrl.signal })
      : fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // simple request: no CORS preflight
        body: JSON.stringify(params),
        signal: ctrl && ctrl.signal,
      });
    return req.then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).finally(function () { if (timer) clearTimeout(timer); });
  }

  // ---------- steps and history ----------

  var PANELS = ['step-1', 'step-2', 'step-3', 'step-done', 'cancel', 'offline'];

  function show(panelId, push) {
    PANELS.forEach(function (id) { $(id).hidden = id !== panelId; });
    var n = { 'step-1': 1, 'step-2': 2, 'step-3': 3 }[panelId] || 0;
    var steps = document.querySelector('.bk-steps');
    steps.hidden = !n;
    Array.prototype.forEach.call(steps.children, function (li) {
      var s = Number(li.getAttribute('data-step'));
      li.className = s === n ? 'is-current' : s < n ? 'is-done' : '';
      if (s === n) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
    });
    if (push) history.pushState({ panel: panelId }, '');
    var h = $(panelId).querySelector('h2');
    window.scrollTo(0, 0);
    if (h && push !== null) h.focus({ preventScroll: true });
  }

  window.addEventListener('popstate', function (e) {
    var panel = (e.state && e.state.panel) || 'step-1';
    if (panel === 'step-done' || panel === 'cancel') return;
    if (state.booking) { // after a booking, "back" starts over instead of resubmitting
      state.booking = null;
      state.service = null; state.selectedIds = []; state.startMs = null;
      renderServices($('service-search').value); renderPicks();
      panel = 'step-1';
    }
    if (panel !== 'step-1' && !state.service) panel = 'step-1';
    if (panel === 'step-3' && !state.startMs) panel = 'step-2';
    status(state.pendingStatus || '', 'warn');
    state.pendingStatus = null;
    if (panel === 'step-2') { refreshIfStale(); renderStep2(); }
    show(panel, false);
  });

  // ---------- data ----------

  function loadServices() {
    return fetch('/pricing.json', { cache: 'no-cache' }).then(function (r) { return r.json(); }).then(function (json) {
      state.services = json.services.filter(function (s) { return s.id && s.duration > 0 && s.bookable !== false; });
      state.services.forEach(function (s) { state.byId[s.id] = s; });
    });
  }

  function loadAvailability() {
    var request = trial ? api('POST', {action:'trial_availability', trial:trial}) : api('GET', {action:'availability'});
    state.availabilityPromise = request.then(function (av) {
      if (!av.ok) throw new Error(av.error || 'availability');
      av.receivedAt = Date.now();
      state.availability = av;
      return av;
    });
    return state.availabilityPromise;
  }

  /** Drops availability older than two minutes so the page never offers long-gone times. */
  function refreshIfStale() {
    var av = state.availability;
    if (av && Date.now() - av.receivedAt > AVAILABILITY_MAX_AGE_MS) {
      state.availability = null;
      loadAvailability().catch(function () {});
    }
  }

  function slotsForService(service) {
    var av = state.availability;
    var lead = av.notBeforeMs - av.generatedMs; // minimum notice, kept as time passes
    return S.computeSlots({
      windows: av.windows,
      busy: av.busy,
      durationMin: service.duration,
      bufferMin: av.bufferMin,
      stepMin: av.stepMin,
      notBeforeMs: Math.max(av.notBeforeMs, Date.now() + lead),
    });
  }

  // ---------- step 1: services ----------

  function renderServices(filter) {
    var list = $('service-list');
    list.innerHTML = '';
    var q = (filter || '').trim().toLowerCase();
    var groups = [];
    var byGroup = {};
    state.services.forEach(function (s) {
      var g = (s.categories && s.categories[0]) || 'Muu';
      if (!byGroup[g]) { byGroup[g] = []; groups.push(g); }
      if (!q || (s.name + ' ' + (s.description || '') + ' ' + g).toLowerCase().indexOf(q) !== -1) byGroup[g].push(s);
    });
    var shown = 0;
    groups.forEach(function (g) {
      var items = byGroup[g];
      if (!items.length) return;
      shown += items.length;
      var details = el('details', { class: 'bk-group', open: q ? true : false }, [
        el('summary', {}, [el('span', { text: g }), el('span', { class: 'bk-count', text: items.length + '' })]),
      ]);
      var ul = el('ul', { class: 'bk-service-list' });
      items.forEach(function (s) {
        var desc = (s.description || '').trim().split(/\n\s*\n/, 1)[0];
        if (desc.length > 110) desc = desc.slice(0, 105).replace(/\s+\S*$/, '') + '…';
        ul.appendChild(el('li', {}, [el('button', {
          type: 'button', class: 'bk-service', 'data-id': s.id,
          'aria-pressed': String(state.selectedIds.indexOf(s.id) !== -1),
          onclick: function () { togglePick(s.id); },
        }, [
          el('span', { class: 'bk-service-name', text: s.name }),
          el('span', { class: 'bk-service-meta', text: duration(s.duration) + ' · ' + price(s.price) }),
          desc ? el('span', { class: 'bk-service-desc', text: desc }) : null,
        ])]));
      });
      details.appendChild(ul);
      list.appendChild(details);
    });
    if (!shown) list.appendChild(el('p', { class: 'bk-empty', text: 'Ei leidnud sellist teenust. Proovi teist sõna või helista ' + PHONE + '.' }));
  }

  function combinedVisit() {
    var items = state.selectedIds.map(function (id) { return state.byId[id]; });
    return { name: items.map(function (s) { return s.name; }).join(' + '),
      price: items.reduce(function (n, s) { return n + Number(s.price); }, 0),
      duration: items.reduce(function (n, s) { return n + s.duration; }, 0) };
  }

  function renderPicks() {
    var ids = state.selectedIds, box = $('picked-services');
    box.textContent = '';
    $('pick-next').disabled = ids.length === 0;
    if (!ids.length) { box.textContent = 'Ühtegi teenust pole valitud.'; return; }
    var total = combinedVisit();
    box.appendChild(el('strong', {text: 'Kokku: ' + duration(total.duration) + ' · ' + price(total.price)}));
    var chips = el('div', {class: 'bk-picked-list'});
    ids.forEach(function (id) {
      var item = state.byId[id];
      chips.appendChild(el('button', {type:'button', class:'bk-picked-item', text:item.name + ' ×',
        'aria-label':'Eemalda ' + item.name, onclick:function () { togglePick(id); }}));
    });
    box.appendChild(chips);
  }

  function togglePick(id) {
    var at = state.selectedIds.indexOf(id);
    if (at < 0) state.selectedIds.push(id); else state.selectedIds.splice(at, 1);
    state.service = null; state.startMs = null; state.requestId = null;
    var btn = document.querySelector('.bk-service[data-id="' + id + '"]');
    if (btn) btn.setAttribute('aria-pressed', String(at < 0));
    renderPicks();
  }

  $('pick-next').addEventListener('click', function () { chooseVisit(true); });
  function chooseVisit(push) {
    if (!state.selectedIds.length) return;
    state.service = combinedVisit();
    state.date = null;
    state.startMs = null;
    state.month = null;
    status('');
    refreshIfStale();
    renderStep2();
    show('step-2', push);
  }

  // ---------- step 2: calendar and times ----------

  function renderChosen() {
    var s = state.service;
    var box = $('chosen-service');
    box.innerHTML = '';
    box.appendChild(el('div', {}, [
      el('strong', { text: s.name }),
      el('span', { class: 'bk-service-meta', text: duration(s.duration) + ' · ' + price(s.price) }),
    ]));
    box.appendChild(el('button', { type: 'button', class: 'bk-link', text: 'Muuda valikut', onclick: function () { history.back(); } }));
  }

  function renderStep2() {
    renderChosen();
    var area = $('calendar-area');
    if (!state.availability) {
      $('calendar').hidden = true;
      $('times').innerHTML = '<p class="bk-loading">Laen vabu aegu…</p>';
      state.availabilityPromise.then(function () {
        if (state.service && !$('step-2').hidden) renderStep2();
      }, function () { show('offline', false); });
      return;
    }
    $('calendar').hidden = false;
    var byDay = S.groupByDay(slotsForService(state.service));
    state.byDay = byDay;
    var days = Object.keys(byDay);
    if (!days.length) {
      $('calendar').hidden = true;
      $('times').innerHTML = '';
      $('times').appendChild(el('p', { class: 'bk-empty' }, [
        'Järgmise 12 nädala jooksul sellele valikule vabu aegu ei ole. Palun helista ',
        el('a', { href: 'tel:+37255697525', text: PHONE }), ', küll leiame aja.',
      ]));
      area.className = '';
      return;
    }
    var firstMonth = days[0].slice(0, 7);
    if (!state.month || state.month < firstMonth) state.month = firstMonth;
    renderCalendar();
  }

  function monthShift(ym, n) {
    var y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) - 1 + n;
    y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
    return y + '-' + (m < 9 ? '0' : '') + (m + 1);
  }

  function renderCalendar(scrollToTimes) {
    var ym = state.month;
    // groupByDay returns chronologically ordered keys. Keep a chosen day only
    // while it is still available in the month the customer is looking at.
    var days = Object.keys(state.byDay);
    if (!state.date || state.date.slice(0, 7) !== ym || !state.byDay[state.date]) {
      state.date = days.find(function (d) { return d.slice(0, 7) === ym; }) || null;
    }
    var today = S.localParts(Date.now()).date;
    var lastDay = S.localParts(state.availability.horizonEndMs - 1).date;
    $('cal-month').textContent = MONTHS[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4);
    // Do not offer empty months before the first available day (including pre-launch dates).
    $('cal-prev').disabled = ym <= days[0].slice(0, 7);
    $('cal-next').disabled = ym >= lastDay.slice(0, 7);
    var grid = $('cal-grid');
    grid.innerHTML = '';
    var head = el('div', { class: 'bk-cal-row bk-cal-wd', 'aria-hidden': 'true' });
    WD_SHORT.forEach(function (w) { head.appendChild(el('span', { text: w })); });
    grid.appendChild(head);
    var first = ym + '-01';
    var lead = S.localParts(S.localToUtc(first, '12:00')).isoDow - 1;
    var row = el('div', { class: 'bk-cal-row' });
    for (var i = 0; i < lead; i++) row.appendChild(el('span', { class: 'bk-day is-blank', 'aria-hidden': 'true' }));
    for (var d = first; d.slice(0, 7) === ym; d = S.addDays(d, 1)) {
      var n = (state.byDay[d] || []).length;
      var label = dayLabel(d) + (n ? ', ' + n + ' vaba aega' : ', vabu aegu pole');
      var cls = 'bk-day' + (n ? ' has-slots' : '') + (d === state.date ? ' is-selected' : '') + (d === today ? ' is-today' : '');
      var cell = n
        ? el('button', { type: 'button', class: cls, 'aria-label': label, 'aria-pressed': d === state.date ? 'true' : 'false',
          onclick: (function (day) { return function () { state.date = day; renderCalendar(true); }; })(d) },
          [String(Number(d.slice(8)))])
        : el('span', { class: cls, 'aria-hidden': 'true' }, [String(Number(d.slice(8)))]);
      row.appendChild(el('span', { class: 'bk-cell' }, [cell]));
      if (row.children.length === 7) { grid.appendChild(row); row = el('div', { class: 'bk-cal-row' }); }
    }
    if (row.children.length) grid.appendChild(row);
    renderTimes(scrollToTimes);
  }

  function renderTimes(scroll) {
    var box = $('times');
    box.innerHTML = '';
    if (!state.date) {
      box.appendChild(el('p', { class: 'bk-empty', text: 'Sel kuul pole valitud teenustele vabu aegu.' }));
      return;
    }
    var slots = state.byDay[state.date] || [];
    var rel = relativeDay(state.date);
    box.appendChild(el('h3', { text: (rel ? rel.charAt(0).toUpperCase() + rel.slice(1) + ', ' : '') + dayLabel(state.date) }));
    var wrap = el('div', { class: 'bk-time-grid' });
    slots.forEach(function (ms) {
      wrap.appendChild(el('button', {
        type: 'button', class: 'bk-time', text: timeOf(ms),
        'aria-label': 'kell ' + timeOf(ms) + ', ' + dayLabel(state.date),
        onclick: function () { chooseTime(ms); },
      }));
    });
    box.appendChild(wrap);
    if (scroll && window.matchMedia('(max-width: 760px)').matches) box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function chooseTime(ms) {
    state.startMs = ms;
    state.requestId = newRequestId();
    status('');
    renderSummary();
    $('submit-btn').textContent = 'Saada broneeringusoov';
    show('step-3', true);
  }


  function changeMonth(offset) {
    state.month = monthShift(state.month, offset);
    state.startMs = null;
    state.requestId = null;
    renderCalendar();
  }
  $('cal-prev').addEventListener('click', function () { changeMonth(-1); });
  $('cal-next').addEventListener('click', function () { changeMonth(1); });

  // ---------- step 3: details ----------

  function renderSummary() {
    var s = state.service, ms = state.startMs;
    var box = $('summary');
    box.innerHTML = '';
    box.appendChild(el('dl', {}, [
      el('dt', { text: 'Teenused' }), el('dd', { text: s.name }),
      el('dt', { text: 'Aeg' }), el('dd', { text: dayLabel(S.localParts(ms).date) + ' kell ' + timeOf(ms) + '–' + timeOf(ms + s.duration * 60000) }),
      el('dt', { text: 'Hind' }), el('dd', { text: price(s.price) + ' (tasumine kohapeal)' }),
    ]));
    box.appendChild(el('button', { type: 'button', class: 'bk-link', text: 'Muuda aega', onclick: function () { history.back(); } }));
    box.appendChild(el('p', { class: 'bk-approval-note', text: 'Saadame Sulle esmalt teate, et soov on kätte saadud. Aeg on kindel alles pärast Ilvi kinnitust. Veebis saad soovi või broneeringu tühistada, kui alguseni on vähemalt 24 tundi.' }));
  }

  var EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[A-Za-z]{2,}$/;

  function fieldError(name, msg) {
    var input = $('f-' + name);
    $('e-' + name).textContent = msg || '';
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  }

  function validate(form) {
    var errors = {};
    var name = form.name.value.trim();
    var phoneDigits = form.phone.value.replace(/[^\d]/g, '');
    var email = form.email.value.trim();
    if (name.length < 2) errors.name = 'Palun kirjuta oma nimi.';
    if (phoneDigits.length < 7 || phoneDigits.length > 15) errors.phone = 'Palun kontrolli telefoninumbrit.';
    if (!EMAIL_RE.test(email)) errors.email = 'Palun kontrolli e-posti aadressi.';
    ['name', 'phone', 'email'].forEach(function (k) { fieldError(k, errors[k]); });
    return errors;
  }

  $('details-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var form = e.target;
    var errors = validate(form);
    var firstBad = ['name', 'phone', 'email'].filter(function (k) { return errors[k]; })[0];
    if (firstBad) { $('f-' + firstBad).focus(); return; }
    var btn = $('submit-btn');
    btn.disabled = true;
    btn.textContent = 'Saadan soovi…';
    status('');
    api('POST', {
      action: 'book',
      serviceIds: state.selectedIds.slice(),
      trial: trial,
      startMs: state.startMs,
      name: form.name.value,
      phone: form.phone.value,
      email: form.email.value.trim(),
      comment: form.comment.value,
      website: form.website.value,
      requestId: state.requestId,
    }).then(function (r) {
      if (r.ok) return done(r.booking, form.email.value.trim());
      if (r.error === 'slot_taken') {
        state.startMs = null;
        state.availability = null;
        loadAvailability().catch(function () {});
        state.pendingStatus = 'Kahjuks broneeriti see aeg just ära. Palun vali uus aeg.';
        history.back(); // back to the time list, without stacking history entries
        return;
      }
      if (r.error === 'booking_closed') { show('offline', false); return; }
      if (r.error === 'unavailable' || r.error === 'daily_limit') {
        return status('Veebibroneerimine on täna ajutiselt suletud. Palun helista ' + PHONE + ' või kirjuta WhatsAppis.', 'warn');
      }
      if (r.error === 'invalid' && r.fields) {
        r.fields.forEach(function (k) { fieldError(k, k === 'phone' ? 'Palun kontrolli telefoninumbrit.' : k === 'email' ? 'Palun kontrolli e-posti aadressi.' : 'Palun kirjuta oma nimi.'); });
        return;
      }
      if (r.error === 'too_many') return status('Sul on juba mitu tulevast broneeringut. Uue aja jaoks palun helista ' + PHONE + '.', 'warn');
      status('Broneerimine ei õnnestunud. Palun proovi uuesti või helista ' + PHONE + '.', 'error');
    }).catch(function () {
      status('Ühendus katkes. Palun vajuta nuppu uuesti: kui aeg jõudis juba kinni panna, topelt broneeringut ei teki.', 'error');
    }).finally(function () {
      btn.disabled = false;
      btn.textContent = 'Saada broneeringusoov';
    });
  });

  // ---------- done ----------

  function done(b, email) {
    state.booking = b;
    var pending = b.status === 'pending';
    $('done-h').textContent = pending ? 'Soov on kätte saadud' : 'Aeg on broneeritud!';
    $('ics-btn').hidden = pending; // nothing to add before Ilvi confirms
    var body = $('done-body');
    body.innerHTML = '';
    body.appendChild(el('dl', { class: 'bk-summary-dl' }, [
      el('dt', { text: 'Teenused' }), el('dd', { text: b.serviceName }),
      el('dt', { text: 'Aeg' }), el('dd', { text: dayLabel(S.localParts(b.startMs).date) + ' kell ' + timeOf(b.startMs) + '–' + timeOf(b.startMs + b.durationMin * 60000) }),
      el('dt', { text: 'Kokku' }), el('dd', { text: duration(b.durationMin) + ' · ' + price(b.price) }),
      el('dt', { text: 'Aadress' }), el('dd', {}, ['Pargi 10-10, Tartu', el('br'), 'Välisuksel vali number 10']),
    ]));
    if (pending) {
      body.appendChild(el('p', {}, [el('strong', {text:'Aeg ei ole veel kinnitatud.'}), ' Ilvi vaatab soovi üle ja saadab vastuse aadressile ', el('strong', {text:email}), '.']));
      if (b.mailed === false) body.appendChild(el('p', {text:'Soov on kirjas, kuid esimest e-kirja ei õnnestunud saata.'}));
      body.appendChild(el('p', {}, ['Kiire küsimuse korral helista ', el('a', { href: 'tel:+37255697525', text: PHONE }), '.']));
    } else if (b.mailed === false) {
      body.appendChild(el('p', {}, ['Sinu aeg on kirjas, kuid kinnituskirja saatmine ebaõnnestus. Tühistamiseks või küsimustega helista ',
        el('a', { href: 'tel:+37255697525', text: PHONE }), '.']));
    } else {
      body.appendChild(el('p', {}, ['Kinnitus on teel aadressile ', el('strong', { text: email }), '. Kui kirja mõne minuti jooksul pole, vaata ka rämpsposti kausta.']));
      body.appendChild(el('p', { text: 'Tühistada saad kirjas oleva lingi kaudu kuni 24 tundi enne.' }));
    }
    document.getElementById('details-form').reset();
    show('step-done', true);
  }

  function icsFor(b) {
    var t = function (ms) { return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); };
    return [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Pargi Ilustuudio//Broneering//ET', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
      'UID:' + b.id + '@pargiilustuudio.eu', 'DTSTAMP:' + t(Date.now()),
      'DTSTART:' + t(b.startMs), 'DTEND:' + t(b.startMs + b.durationMin * 60000),
      'SUMMARY:' + b.serviceName.replace(/([,;\\])/g, '\\$1') + ' – Pargi Ilustuudio',
      'LOCATION:Pargi 10-10\\, 50103 Tartu',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
  }

  $('ics-btn').addEventListener('click', function () {
    if (!state.booking) return;
    var url = URL.createObjectURL(new Blob([icsFor(state.booking)], { type: 'text/calendar' }));
    var a = el('a', { href: url, download: 'pargi-ilustuudio.ics' });
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1000);
  });

  // ---------- cancel ----------

  function startCancel(id, token) {
    show('cancel', false);
    var box = $('cancel-body');
    api('GET', { action: 'booking', id: id, t: token }).then(function (r) {
      box.innerHTML = '';
      if (!r.ok) {
        box.appendChild(el('p', { text: 'Seda broneeringut ei leitud. Võimalik, et see on juba tühistatud.' }));
        box.appendChild(el('p', {}, [el('a', { class: 'cta primary', href: '/broneeri/', text: 'Broneeri uus aeg' })]));
        return;
      }
      var b = r.booking;
      var pending = b.status === 'pending';
      $('cancel-h').textContent = pending ? 'Broneeringusoovi tagasivõtmine' : 'Broneeringu tühistamine';
      box.appendChild(el('p', { text: 'Tere, ' + b.firstName + '!' + (pending ? ' Ilvi pole seda soovi veel kinnitanud.' : '') }));
      box.appendChild(el('dl', { class: 'bk-summary-dl' }, [
        el('dt', { text: 'Teenused' }), el('dd', { text: b.serviceName }),
        el('dt', { text: 'Aeg' }), el('dd', { text: dayLabel(S.localParts(b.startMs).date) + ' kell ' + timeOf(b.startMs) }),
      ]));
      if (!b.cancellable) {
        box.appendChild(el('p', {}, ['Veebis saab tühistada kuni 24 tundi enne. Palun helista ', el('a', { href: 'tel:+37255697525', text: PHONE }), '.']));
        return;
      }
      var yes = pending ? 'Jah, võta soov tagasi' : 'Jah, tühista broneering';
      var btn = el('button', { type: 'button', class: 'cta accent', text: yes });
      btn.addEventListener('click', function () {
        btn.disabled = true;
        btn.textContent = 'Tühistan…';
        api('POST', { action: 'cancel', id: id, t: token }).then(function (c) {
          box.innerHTML = '';
          if (c.ok) {
            box.appendChild(el('p', { class: 'bk-ok', text: (pending ? 'Soov on tagasi võetud.' : 'Broneering on tühistatud.') + ' Kinnitus tuleb ka e-postile.' }));
          } else if (c.error === 'too_late') {
            box.appendChild(el('p', { text: 'Tühistamiseks on veebis liiga hilja. Palun helista ' + PHONE + '.' }));
          } else {
            box.appendChild(el('p', { text: 'Broneeringut ei leitud. Võimalik, et see on juba tühistatud.' }));
          }
          box.appendChild(el('p', {}, [el('a', { class: 'cta primary', href: '/broneeri/', text: 'Broneeri uus aeg' })]));
        }).catch(function () {
          btn.disabled = false;
          btn.textContent = yes;
          status('Ühendus katkes. Palun proovi uuesti või helista ' + PHONE + '.', 'error');
        });
      });
      box.appendChild(el('div', { class: 'bk-actions' }, [btn, el('a', { class: 'cta outline', href: '/', text: 'Ei, jätan alles' })]));
    }).catch(function () {
      box.innerHTML = '';
      box.appendChild(el('p', { text: 'Broneeringu laadimine ei õnnestunud. Palun proovi hiljem uuesti või helista ' + PHONE + '.' }));
    });
  }

  // ---------- start ----------

  function init() {
    var params = new URLSearchParams(location.search);
    if (!API) { show('offline', false); return; }
    if (params.get('tuhista')) {
      var id = params.get('tuhista'), token = params.get('t') || '';
      history.replaceState({ panel: 'cancel' }, '', location.pathname); // keep the token out of history
      startCancel(id, token);
      return;
    }
    if (cfg.bookingOpen === false && !trial) {
      $('offline').querySelector('h2').textContent = 'Veebibroneerimine avatakse peagi';
      show('offline', false);
      return;
    }
    history.replaceState({ panel: 'step-1' }, '');
    show('step-1', null);
    var avReady = loadAvailability();
    if (trial && cfg.bookingOpen === false) {
      $('trial-note').hidden = false;
      avReady.catch(function () { show('offline', false); status('Proovilinki ei õnnestunud avada. Kontrolli linki ja internetiühendust.', 'warn'); });
    } else { avReady.catch(function () {}); }
    loadServices().then(function () {
      renderServices('');
      var pre = params.get('teenus');
      if (pre && state.byId[pre]) { togglePick(pre); var preBtn = document.querySelector('.bk-service[aria-pressed="true"]'); if (preBtn) preBtn.closest('details').open = true; }
      else renderPicks();
    }).catch(function () { show('offline', false); });
    $('service-search').addEventListener('input', function (e) { renderServices(e.target.value); });
  }

  window.addEventListener('hashchange', function () {
    var next = new URLSearchParams(location.hash.slice(1)).get('proov');
    if (next && next !== trial && /^[A-Za-z0-9_-]{24,64}$/.test(next)) location.reload();
  });
  init();
})();
