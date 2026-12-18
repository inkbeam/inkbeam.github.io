// InkBeam Web (inkbeam.app/web, was "Desk" at /desk, which still redirects here): edit and make InkBeam notes on a computer.
//
// The notes live on the phone. Desk connects to it like a big screen (the 3-character code, over InkBeam's
// end-to-end encrypted relay: relay.js), says hello as Desk ("ed":1), and the phone asks "Let this computer edit your
// notes?". After that Desk lists the phone's notes, opens any of them, and sends changes as small edit messages
// ({"t":"dk","op":"edit",…}); the phone makes each change itself (see DeskHost.kt in the app) and answers with the ids
// of new items. Changes show here at once and are sent in order, one batch at a time.
//
// Lessons can also be made here with no phone at all ("On this computer"): kept in this browser (IndexedDB), saved as
// a .bnote file if wanted, and sent to the phone as a new note once it connects.
(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const RELAY_HTTP = (location.hostname === "localhost" && new URLSearchParams(location.search).get("relay")) || "https://relay.inkbeam.app";
  const LS = (() => { try { localStorage.setItem("ib.t", "1"); localStorage.removeItem("ib.t"); return localStorage; } catch (e) { const m = new Map(); return { getItem: k => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; } })();
  const SS = (() => { try { sessionStorage.setItem("ib.t", "1"); sessionStorage.removeItem("ib.t"); return sessionStorage; } catch (e) { return LS; } })();

  // ======================================================================== small helpers
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => { const a = crypto.getRandomValues(new Uint8Array(12)); return Array.from(a, b => b.toString(16).padStart(2, "0")).join(""); };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : uid().replace(/(.{8})(.{4})(.{4})(.{4})(.{8})/, "$1-$2-$3-$4-$5"));
  let toastTimer = 0;
  function toast(text, err, ms) {
    const t = $("toast"); t.textContent = text; t.className = err ? "err" : ""; t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms || (err ? 6000 : 3200));
  }
  function busy(text) { const b = $("busy"); if (text) { b.textContent = text; b.hidden = false; } else b.hidden = true; }
  function when(ms) {
    const d = new Date(ms), now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
  }
  const hex = c => "#" + ((c >>> 0) & 0xffffff).toString(16).padStart(6, "0");

  // a small dialog: fields [{k, label, value, type:"text"|"select", options:[[v, label]]}] → values, or null if cancelled
  function ask(title, fields, ok, body) {
    return new Promise(resolve => {
      const d = $("dlg"); $("dlgt").textContent = title; $("dlgok").textContent = ok || "OK";
      const b = $("dlgb"); b.innerHTML = body ? "<p>" + body + "</p>" : "";
      const inputs = {};
      for (const f of fields || []) {
        const l = document.createElement("label"); l.textContent = f.label; b.appendChild(l);
        let el;
        if (f.type === "select") {
          el = document.createElement("select");
          for (const [v, t] of f.options) { const o = document.createElement("option"); o.value = v; o.textContent = t; el.appendChild(o); }
          el.value = f.value || "";
        } else if (f.type === "seg") {
          el = document.createElement("div"); el.className = "seg";
          for (const [v, t] of f.options) {
            const lb = document.createElement("label");
            lb.innerHTML = '<input type="radio" name="' + f.k + '" value="' + esc(v) + '"' + (v === f.value ? " checked" : "") + ">" + esc(t);
            el.appendChild(lb);
          }
          el.value = f.value;
          el.addEventListener("change", e => { el.value = e.target.value; });
        } else { el = document.createElement("input"); el.value = f.value || ""; el.maxLength = 80; }
        b.appendChild(el); inputs[f.k] = el;
      }
      d.onclose = () => {
        if (d.returnValue !== "ok") { resolve(null); return; }
        const out = {}; for (const k in inputs) out[k] = inputs[k].value; resolve(out);
      };
      d.returnValue = ""; d.showModal();
      const first = b.querySelector("input:not([type=radio]),select"); if (first) { first.focus(); if (first.select) first.select(); }
    });
  }
  const confirmIt = (title, body, ok) => ask(title, [], ok, body).then(v => !!v);

  // a menu at a point: [[label, fn, "danger"?] | "-"]
  function menu(x, y, items) {
    const m = $("menu"); m.innerHTML = "";
    for (const it of items) {
      if (it === "-") { m.appendChild(document.createElement("hr")); continue; }
      const b = document.createElement("button"); b.textContent = it[0]; b.setAttribute("role", "menuitem");
      if (it[2]) b.className = it[2];
      b.onclick = () => { m.hidden = true; it[1](); };
      m.appendChild(b);
    }
    m.hidden = false;
    const r = m.getBoundingClientRect();
    m.style.left = Math.min(x, innerWidth - r.width - 8) + "px"; m.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
    const first = m.querySelector("button"); if (first) first.focus();
  }
  addEventListener("pointerdown", e => { if (!$("menu").hidden && !$("menu").contains(e.target)) $("menu").hidden = true; }, true);
  addEventListener("keydown", e => { if (e.key === "Escape" && !$("menu").hidden) { $("menu").hidden = true; e.stopPropagation(); } }, true);

  // ======================================================================== the phone connection
  // "<room>.<phone's public key>.<its scrambled address>.<d|r>.<monitor code>" (written by the phone, see connect.html)
  function parseX(x) {
    const m = typeof x === "string" && /^([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{60,160})\.([0-9a-f]{0,16})\.([dr])\.([0-9]{6})$/.exec(x);
    return m ? { room: m[1], pk: m[2], code: m[5], raw: x } : null;
  }
  const SHORT = /^[2-9ABCDEFGHJKMNPQRSTVWXYZ]{3}$/;
  let relay = null, sock = null, phone = null;   // phone: { x, room, ok, pro, left, leftAt, cur }
  const myKey = (() => { let k = LS.getItem("desk.key"); if (!k || !/^[A-Za-z0-9]{16}$/.test(k)) { k = uid().slice(0, 16).replace(/[^A-Za-z0-9]/g, "a"); LS.setItem("desk.key", k); } return k; })();
  const tokenKey = room => "desk.ibd." + room;
  const getToken = room => SS.getItem(tokenKey(room)) || LS.getItem(tokenKey(room)) || "";
  function setToken(room, v, keep) { SS.removeItem(tokenKey(room)); LS.removeItem(tokenKey(room)); if (v) (keep ? LS : SS).setItem(tokenKey(room), v); }

  function setConn(state, text) {
    const p = $("conn"); p.className = "pill " + (state || ""); $("connt").textContent = text;
    $("disconnect").hidden = !relay;
    renderCurNote();   // "Current note" only while the phone is connected
  }

  async function lookUp(c) {
    const r = await fetch(RELAY_HTTP + "/code/c/" + c, { cache: "no-store" });
    if (r.status === 429) throw Object.assign(new Error("slow"), { slow: true });
    return r.ok ? await r.json() : null;
  }

  async function connectCode(c) {
    const m = $("cmsg"); m.className = ""; m.textContent = "Looking up the code…";
    try {
      const d = await lookUp(c);
      const r = d && parseX(d.x);
      if (!r) { m.className = "err"; m.textContent = d ? "This phone can't connect over the internet. Check InkBeam is up to date and online." : "That code isn't active. Codes last 10 minutes: check the one on your phone now."; return; }
      LS.setItem("desk.phone", JSON.stringify({ x: r.raw }));
      start(r);
    } catch (e) {
      m.className = "err";
      m.innerHTML = e && e.slow ? "Too many codes were tried from this network. Wait a few minutes." :
        'Can\'t reach InkBeam from this network. Ask IT to allow <b>inkbeam.app</b> and <b>relay.inkbeam.app</b>.';
    }
  }

  // ---- scan to connect: the same one-time session as inkbeam.app/connect. The phone's Scan sends its details to the
  // relay (/session/<id>, read once); this page asks every 2 seconds while it's showing and the phone isn't connected.
  let qrPoll = 0, qrTimer = 0, qrSid = "";
  function stopQr() { clearInterval(qrPoll); clearTimeout(qrTimer); qrPoll = 0; qrSid = ""; }
  function startQr() {
    stopQr();
    const box = $("qrBox");
    if (typeof qrcode !== "function") { box.hidden = true; $("codeOnly").hidden = false; return; }   // offline: the code still works
    const abc = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
    const sid = Array.from(crypto.getRandomValues(new Uint8Array(24)), b => abc[b % abc.length]).join("");
    try {
      const q = qrcode(0, "M"); q.addData("https://inkbeam.app/connect#s=" + sid); q.make();
      $("webqr").innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    } catch (e) { box.hidden = true; $("codeOnly").hidden = false; return; }
    box.hidden = false; $("codeOnly").hidden = true;
    qrSid = sid;
    qrPoll = setInterval(async () => {
      if (document.hidden || relay || qrSid !== sid) return;
      try {
        const res = await fetch(RELAY_HTTP + "/session/" + sid, { cache: "no-store" });
        if (!res.ok || qrSid !== sid) return;
        const v = await res.json();
        const r = parseX(v && v.x);
        stopQr();
        if (!r) { $("cmsg").className = "err"; $("cmsg").textContent = "This phone can't connect over the internet. Check InkBeam is up to date and online."; startQr(); return; }
        LS.setItem("desk.phone", JSON.stringify({ x: r.raw }));
        start(r);
      } catch (_) {}
    }, 2000);
    qrTimer = setTimeout(() => { if (!relay) startQr(); }, 10 * 60 * 1000);   // a fresh code every 10 minutes
  }

  function start(r) {
    stopQr(); $("qrBox").hidden = true; $("codeOnly").hidden = false;   // connecting: the code box stays for a retry
    stop(true);
    phone = { x: r.raw, room: r.room, ok: false, pro: false, left: -1, cur: "" };
    $("cmsg").className = ""; $("cmsg").textContent = "Connecting…";
    setConn("wait", "Connecting…");
    relay = new InkRelay({
      base: RELAY_HTTP.replace(/^http/, "ws"), room: r.room, pk: r.pk, code: r.code, df: true,
      device: () => getToken(r.room),
      onState: s => relayState(s),
    });
    relay.start();
  }

  function stop(quiet) {
    if (relay) { try { relay.stop(); } catch (_) {} }
    relay = null; sock = null;
    const was = phone && phone.ok;
    if (phone) phone.ok = false;
    pending.forEach(p => p.reject(new Error("Not connected"))); pending.clear();
    uploads.forEach(u => u.reject(new Error("Not connected"))); uploads.clear();
    queue.length = 0; sending = false;
    if (!quiet) { setConn("", "Not connected"); showConnect(); }
    if (was && doc && doc.kind === "phone") setReadOnly(true);
    tryPill();
  }

  function relayState(s) {
    if (s === "open") {
      sock = relay.socket();
      sock.onopen = () => sock.send(JSON.stringify({ t: "hi", k: myKey, n: deviceName(), ed: 1 }));
      sock.onmessage = e => onLine(e.data);
      sock.onclose = () => { if (phone) phone.ok = false; if (doc && doc.kind === "phone") setReadOnly(true); };
      setConn("wait", "Waiting for your phone…");
    } else if (s === "waiting") { setConn("wait", "Waiting for your phone"); $("connectCard").hidden = false; $("reconnect").hidden = true; showSide(); $("cmsg").textContent = "Open InkBeam on your phone. If nothing happens, tap Connect a screen there."; if (phone) phone.ok = false; if (doc && doc.kind === "phone") setReadOnly(true); }
    else if (s === "connecting") { if (!phone || !phone.ok) setConn("wait", "Connecting…"); }
    else if (s === "bad") {
      LS.removeItem("desk.phone"); stop();
      $("cmsg").className = "err"; $("cmsg").textContent = "That connection is old. Type the code your phone shows now.";
    }
  }

  function deviceName() {
    const ua = navigator.userAgent;
    const os = /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "Chromebook" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "computer";
    return "InkBeam Web on " + os;
  }

  function send(o) { if (sock && sock.readyState === 1) { sock.send(JSON.stringify(o)); return true; } return false; }

  // requests answered by the phone with the same "q"
  let qn = 0;
  const pending = new Map();
  function req(op, body, ms) {
    return new Promise((resolve, reject) => {
      if (!phone || !phone.ok) { reject(new Error("Your phone isn't connected.")); return; }
      const q = ++qn;
      const t = setTimeout(() => { pending.delete(q); reject(new Error("Your phone didn't answer. Keep InkBeam open on it.")); }, ms || 30000);
      pending.set(q, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
      if (!send(Object.assign({ t: "dk", op, q }, body))) { pending.delete(q); clearTimeout(t); reject(new Error("Your phone isn't connected.")); }
    });
  }

  function onLine(line) {
    let m; try { m = JSON.parse(line); } catch (_) { return; }
    if (m.t !== "dk") {
      // InkBeam before 1.2.8 doesn't know Desk: it treats this computer as a big screen ("wait" for Allow)
      if (!phone.ok && (m.t === "wait" || m.t === "ok")) {
        const why = "InkBeam on your phone needs an update for InkBeam Web. Update it from Google Play, then connect again.";
        stop(); $("cmsg").className = "err"; $("cmsg").textContent = why; toast(why, true, 9000);
        return;
      }
      // what the phone shows of its open note (Phone view outline): a big-screen message, not a "dk" one
      if (m.t === "vp") {
        if (typeof m.x === "number" && typeof m.w === "number") {
          phoneVp = { id: phone ? phone.cur : "", x: m.x, y: m.y, w: m.w, h: m.h };
          dirty = true;   // the outline (and Follow my phone) glide there in smoothStep()
        }
        return;
      }
      if (doc && doc.kind === "phone" && doc.live) live(m);
      return;
    }
    switch (m.op) {
      case "wait": setConn("wait", "Tap Allow on your phone"); $("cmsg").textContent = "Tap Allow on your phone."; break;
      case "ok":
        phone.ok = true; phone.pro = !!m.pro; phone.cur = m.cur || ""; phone.ln = typeof m.ln === "number" ? m.ln : -1; setLeft(m.left); linesNote();
        if (m.asp > 0.3 && m.asp < 4) { phone.asp = m.asp; LS.setItem("desk.asp", m.asp); }
        if (m.d) setToken(phone.room, m.d, m.r === 1);
        setConn("on", "Phone connected");
        $("cmsg").textContent = "";
        showPhone();
        draftBanner();
        // the note that was open here before the link dropped
        if (doc && doc.kind === "phone") openPhoneNote(doc.id, doc.view);
        break;
      case "no": {
        const why = m.why === "try" ? "InkBeam Web's free hour is used up. Get InkBeam Pro on your phone to keep editing here." :
          "This computer wasn't allowed on your phone.";
        stop(); $("cmsg").className = "err"; $("cmsg").textContent = why; toast(why, true, 8000);
        if (m.why !== "try") LS.removeItem("desk.phone");
        break;
      }
      case "left": setLeft(m.s); break;
      case "look": if (phone) { phone.ln = m.ln; linesNote(); } break;
      case "mon":   // the big screen's area (null: no big screen)
        if (drag && drag.kind === "bs") break;   // being dragged here: this page's copy wins
        bsVp = Array.isArray(m.r) && m.r.length === 4 ? { x: m.r[0], y: m.r[1], w: m.r[2], h: m.r[3] } : null;
        dirty = true; break;
      case "ls": phoneLs = m; phone.cur = m.cur || ""; renderPhoneList(); break;
      case "cur":
        phone.cur = m.id || ""; renderPhoneList();
        if (doc && doc.kind === "phone") { doc.live = doc.id === phone.cur; whereText(); }
        break;
      case "doc": gotDoc(m); break;
      case "gone": if (doc && doc.kind === "phone" && doc.id === m.id) { closeDoc(); toast("That note was moved to Trash on the phone."); } break;
      case "upd": { const u = uploads.get(m.u); if (u) { uploads.delete(m.u); m.err ? u.reject(new Error(m.err)) : u.resolve(m); } break; }
      case "ack": case "made": case "tpld": { const p = pending.get(m.q); if (p) { pending.delete(m.q); p.resolve(m); } break; }
      case "err": {
        const p = pending.get(m.q);
        if (p) { pending.delete(m.q); p.reject(new Error(m.m || "Something went wrong on the phone.")); }
        else toast(m.m || "Something went wrong on the phone.", true);
        break;
      }
    }
  }

  // the free try (Free InkBeam: one hour of Desk), counted on the phone
  function setLeft(s) { if (!phone) return; phone.left = typeof s === "number" ? s : -1; phone.leftAt = Date.now(); tryPill(); }
  function tryPill() {
    const p = $("trypill");
    if (!phone || !phone.ok || phone.left < 0) { p.hidden = true; return; }
    const left = Math.max(0, phone.left - (Date.now() - phone.leftAt) / 1000);
    p.hidden = false;
    p.className = "pill" + (left < 60 ? " last" : left < 300 ? " warn" : "");
    p.textContent = left < 60 ? "Free try · 0:" + String(Math.floor(left)).padStart(2, "0") : "Free try · " + Math.ceil(left / 60) + " min left";
  }
  setInterval(tryPill, 1000);

  // ======================================================================== side lists
  let phoneLs = null, openFolders = new Set(JSON.parse(LS.getItem("desk.open") || "[]"));
  function showConnect() {
    showSide();
    $("connectCard").hidden = false; $("phoneTools").hidden = true; $("phoneList").innerHTML = "";
    let saved = null; try { saved = JSON.parse(LS.getItem("desk.phone") || "null"); } catch (_) {}
    $("reconnect").hidden = !(saved && parseX(saved.x));
    if (!relay) startQr();
  }
  function showPhone() { stopQr(); $("connectCard").hidden = true; $("phoneTools").hidden = false; renderPhoneList(); }

  // the side list: drag its edge to resize, ☰ hides or shows it (on a narrow window it slides over the page)
  const narrow = () => matchMedia("(max-width:760px)").matches;
  function showSide() { if (narrow()) document.body.classList.add("sideOpen"); else document.body.classList.remove("sideHidden"); }
  (() => {
    const b = document.body, root = document.documentElement;
    const setW = w => { w = Math.round(Math.max(220, Math.min(w, Math.max(240, innerWidth * 0.6)))); b.style.setProperty("--sideW", w + "px"); return w; };
    const saved = +LS.getItem("desk.sideW"); if (saved) setW(saved);
    if (LS.getItem("desk.sideHidden") === "1") b.classList.add("sideHidden");
    $("sideBtn").onclick = () => {
      if (narrow()) { b.classList.toggle("sideOpen"); return; }
      const h = b.classList.toggle("sideHidden"); LS.setItem("desk.sideHidden", h ? "1" : "0");
    };
    // « on the list itself hides it; ☰ (top left) or Ctrl+\ brings it back
    $("sideMin").onclick = () => { if (narrow()) { b.classList.remove("sideOpen"); return; } b.classList.add("sideHidden"); LS.setItem("desk.sideHidden", "1"); };
    document.addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && e.key === "\\") { e.preventDefault(); $("sideBtn").click(); } });
    const g = $("sideGrip");
    g.addEventListener("pointerdown", e => {
      e.preventDefault(); g.setPointerCapture(e.pointerId); g.classList.add("on");
      const move = ev => setW(ev.clientX);
      const up = ev => { g.classList.remove("on"); g.removeEventListener("pointermove", move); g.removeEventListener("pointerup", up); g.removeEventListener("pointercancel", up); LS.setItem("desk.sideW", String(setW(ev.clientX))); window.dispatchEvent(new Event("resize")); };
      g.addEventListener("pointermove", move); g.addEventListener("pointerup", up); g.addEventListener("pointercancel", up);
    });
    g.ondblclick = () => { b.style.removeProperty("--sideW"); LS.removeItem("desk.sideW"); window.dispatchEvent(new Event("resize")); };
    // tapping a note in the slid-over list closes it, so the note shows
    $("side").addEventListener("click", e => { if (narrow() && e.target.closest(".list .row:not(.fold)") && !e.target.closest(".more")) b.classList.remove("sideOpen"); });
  })();

  /** The "Current note" button: shown while the phone has a note open (and it isn't the one open here already). */
  function renderCurNote() {
    const b = $("curNote");
    const n = phone && phone.ok && phone.cur && phoneLs ? (phoneLs.notes || []).find(x => x.id === phone.cur) : null;
    b.hidden = !n || $("phoneTools").hidden;
    if (!n) return;
    $("curNoteN").textContent = n.n || "";
    const here = doc && doc.kind === "phone" && doc.id === n.id;
    b.disabled = here; b.title = here ? "This is the note open on your phone" : "Open the note that's open on your phone now";
    b.onclick = () => { if (n.lk) { toast("This note is locked on the phone. Remove its password there to edit it here."); return; } openPhoneNote(n.id); };
  }
  function renderPhoneList() {
    const box = $("phoneList");
    renderCurNote();
    if (!phoneLs || !phone || !phone.ok) return;
    const q = $("search").value.trim().toLowerCase();
    box.innerHTML = "";
    const folders = phoneLs.fold || [], notes = (phoneLs.notes || []).slice().sort((a, b) => b.m - a.m);
    const row = (html, cls, depth) => { const r = document.createElement("div"); r.className = "row " + (cls || ""); r.style.paddingLeft = (8 + depth * 16) + "px"; r.innerHTML = html; box.appendChild(r); return r; };
    const noteRow = (n, depth) => {
      const rowEl = noteRow0(n, depth);
      // Ctrl/Shift+click picks several; drag (one or the picked ones) onto a folder to move them there
      rowEl.classList.toggle("picked", picked.has(n.id));
      rowEl.draggable = true;
      rowEl.title = "Ctrl+click to pick several · drag onto a folder to move";
      rowEl.addEventListener("dragstart", e => {
        const ids = picked.has(n.id) ? [...picked] : [n.id];
        e.dataTransfer.setData("text/x-inkbeam-notes", JSON.stringify(ids)); e.dataTransfer.effectAllowed = "move";
      });
      const open = rowEl.onclick;
      rowEl.onclick = e => {
        if ((e.ctrlKey || e.metaKey || e.shiftKey) && !e.target.closest(".more")) { picked.has(n.id) ? picked.delete(n.id) : picked.add(n.id); bulkBar(); renderPhoneList(); return; }
        open(e);
      };
      return rowEl;
    };
    const noteRow0 = (n, depth) => {
      const tags = (n.id === phone.cur ? '<span class="tag" title="Open on your phone now">PHONE</span>' : "") + (n.lk ? '<span class="tag lock" title="Locked on the phone">LOCKED</span>' : "");
      const r = row('<span class="sw" style="background:' + esc(n.c || "#64b5f6") + '"></span><span class="nm">' + esc(n.n) + "</span>" + tags +
        '<span class="sub">' + esc(when(n.m)) + '</span><button class="more" aria-label="More for ' + esc(n.n) + '">⋯</button>', doc && doc.kind === "phone" && doc.id === n.id ? "sel" : "", depth);
      r.setAttribute("role", "treeitem"); r.tabIndex = 0;
      r.onclick = e => { if (e.target.closest(".more")) return; if (n.lk) { toast("This note is locked on the phone. Remove its password there to edit it here."); return; } openPhoneNote(n.id); };
      r.onkeydown = e => { if (e.key === "Enter") r.click(); };
      r.querySelector(".more").onclick = e => { e.stopPropagation(); const b = e.target.getBoundingClientRect(); noteMenu(n, b.left, b.bottom); };
      return r;
    };
    if (q) {
      const hits = notes.filter(n => n.n.toLowerCase().includes(q));
      if (!hits.length) { box.innerHTML = '<div class="empty">No notes named like that.</div>'; return; }
      hits.forEach(n => noteRow(n, 0));
      return;
    }
    const walk = (parent, depth) => {
      for (const f of folders.filter(f => (f.p || "") === parent).sort((a, b) => a.n.localeCompare(b.n))) {
        const open = openFolders.has(f.id);
        const r = row('<span class="tw">' + (open ? "▾" : "▸") + '</span><span class="nm">' + esc(f.n) + '</span><button class="more" aria-label="More for ' + esc(f.n) + '">⋯</button>', "fold", depth);
        r.setAttribute("role", "treeitem"); r.setAttribute("aria-expanded", open); r.tabIndex = 0;
        r.onclick = e => {
          if (e.target.closest(".more")) return;
          open ? openFolders.delete(f.id) : openFolders.add(f.id); LS.setItem("desk.open", JSON.stringify([...openFolders])); renderPhoneList();
        };
        r.onkeydown = e => { if (e.key === "Enter") r.click(); };
        r.querySelector(".more").onclick = e => { e.stopPropagation(); const b = e.target.getBoundingClientRect(); menu(b.left, b.bottom, [["New note here", () => newPhoneNote(f.id)], ["New folder inside", () => newPhoneFolder(f.id)]]); };
        dropTarget(r, f.id);
        if (open) walk(f.id, depth + 1);
      }
      for (const n of notes.filter(n => (n.f || "") === parent)) noteRow(n, depth);
    };
    walk("", 0);
    // the list's empty space: out of any folder
    box.ondragover = e => { if (e.target === box && e.dataTransfer.types.includes("text/x-inkbeam-notes")) e.preventDefault(); };
    box.ondrop = e => { if (e.target !== box) return; const ids = draggedNotes(e); if (ids) { e.preventDefault(); moveNotes(ids, ""); } };
    if (!notes.length && !folders.length) box.innerHTML = '<div class="empty">No notes on your phone yet. Make one with + Note.</div>';
  }
  $("search").addEventListener("input", renderPhoneList);
  // ---- several notes at once: picked with Ctrl/Shift+click, moved or put in Trash together
  const picked = new Set();
  function draggedNotes(e) { try { const v = JSON.parse(e.dataTransfer.getData("text/x-inkbeam-notes") || "null"); return Array.isArray(v) && v.length ? v : null; } catch (_) { return null; } }
  function dropTarget(el, folder) {
    el.addEventListener("dragover", e => { if (e.dataTransfer.types.includes("text/x-inkbeam-notes")) { e.preventDefault(); el.classList.add("dropin"); } });
    el.addEventListener("dragleave", () => el.classList.remove("dropin"));
    el.addEventListener("drop", e => { el.classList.remove("dropin"); const ids = draggedNotes(e); if (ids) { e.preventDefault(); e.stopPropagation(); moveNotes(ids, folder); } });
  }
  function moveNotes(ids, folder) {
    act(async () => {
      for (const id of ids) await req("mvn", { id, f: folder });
      if (folder) { openFolders.add(folder); LS.setItem("desk.open", JSON.stringify([...openFolders])); }
      const f = folder && phoneLs ? (phoneLs.fold || []).find(x => x.id === folder) : null;
      toast((ids.length === 1 ? "Moved" : "Moved " + ids.length + " notes") + " to " + (f ? "\"" + f.n + "\"" : "no folder") + ".");
      picked.clear(); bulkBar();
    });
  }
  function bulkBar() {
    for (const id of [...picked]) if (!phoneLs || !(phoneLs.notes || []).some(n => n.id === id)) picked.delete(id);
    $("bulk").hidden = !picked.size;
    $("bulkN").textContent = picked.size + (picked.size === 1 ? " note picked" : " notes picked");
  }
  $("bulkMove").onclick = async () => {
    const v = await ask("Move " + picked.size + (picked.size === 1 ? " note" : " notes"), [{ k: "f", label: "Folder", type: "select", options: folderOptions(), value: "" }], "Move");
    if (v) moveNotes([...picked], v.f);
  };
  $("bulkDel").onclick = async () => {
    const n = picked.size;
    if (!await confirmIt("Move " + n + (n === 1 ? " note" : " notes") + " to Trash?", "You can bring them back from Trash on your phone.", "Move to Trash")) return;
    act(async () => { for (const id of [...picked]) await req("del", { id }); toast("Moved " + n + (n === 1 ? " note" : " notes") + " to Trash."); picked.clear(); bulkBar(); });
  };
  $("bulkX").onclick = () => { picked.clear(); bulkBar(); renderPhoneList(); };

  const folderOptions = () => [["", "No folder"]].concat((phoneLs && phoneLs.fold || []).map(f => [f.id, f.n]));
  function noteMenu(n, x, y, extra) {
    menu(x, y, (extra || []).concat([
      ["Open", () => openPhoneNote(n.id)],
      ["Rename…", async () => { const v = await ask("Rename note", [{ k: "n", label: "Name", value: n.n }], "Rename"); if (v && v.n.trim()) act(() => req("ren", { id: n.id, n: v.n.trim() })); }],
      ["Duplicate", () => act(async () => { await req("dup", { id: n.id }); toast("Copied on your phone."); })],
      ["Move to folder…", async () => { const v = await ask("Move to folder", [{ k: "f", label: "Folder", type: "select", options: folderOptions(), value: n.f }], "Move"); if (v) act(() => req("mvn", { id: n.id, f: v.f })); }],
      ["Save as a template…", async () => {
        const v = await ask("Save as a template", [{ k: "n", label: "Template name", value: n.n }], "Save", "Start new notes from it with everything that's on it now.");
        if (v) act(async () => { await req("tpl", { id: n.id, n: v.n.trim() || n.n }); toast("Saved. Pick it under Start from when you make a note."); });
      }],
      "-",
      ["Move to Trash", async () => { if (await confirmIt("Move \"" + n.n + "\" to Trash?", "You can bring it back from Trash on your phone.", "Move to Trash")) act(() => req("del", { id: n.id })); }, "danger"],
    ]));
  }
  async function act(fn) { try { await fn(); } catch (e) { toast(e.message || String(e), true); } }

  async function newPhoneNote(folder) {
    const tpl = (phoneLs && phoneLs.tpl) || [];
    const fields = [{ k: "n", label: "Name", value: "" }];
    if (tpl.length) fields.push({ k: "tp", label: "Start from", type: "select", options: [["", "A blank page"]].concat(tpl.map(t => [t.id, t.n])), value: "" });
    fields.push({ k: "f", label: "Folder", type: "select", options: folderOptions(), value: folder || "" });
    const v = await ask("New note", fields, "Make it");
    if (!v) return;
    act(async () => { const r = await req("new", { n: v.n.trim() || "Untitled", f: v.f || "", tp: v.tp || "" }); openPhoneNote(r.id); });
  }
  async function newPhoneFolder(parent) {
    const v = await ask("New folder", [{ k: "n", label: "Name", value: "" }], "Make it");
    if (v && v.n.trim()) act(async () => { await req("fold", { n: v.n.trim(), p: parent || "" }); if (parent) { openFolders.add(parent); renderPhoneList(); } });
  }
  $("newNote").onclick = () => newPhoneNote("");
  $("newFolder").onclick = () => newPhoneFolder("");

  // tabs
  function tab(which) {
    const p = which === "phone";
    $("tabPhone").setAttribute("aria-selected", p); $("tabDrafts").setAttribute("aria-selected", !p);
    $("panePhone").hidden = !p; $("paneDrafts").hidden = p;
    if (!p) renderDrafts();
  }
  $("tabPhone").onclick = () => tab("phone");
  $("tabDrafts").onclick = () => tab("drafts");

  // ======================================================================== the open note: model
  // doc: { kind: "phone"|"draft", id, name, bg, strokes[], byId, texts: Map, images: Map, live, ro, undo[], redo[], alias: Map, real: Map, view }
  let doc = null;
  const BG0 = { type: 1, sp: 32, op: 0.35, c: "#4a90d9", paper: "#ffffff", pm: 0, pw: 612, ph: 792, pc: 1 };
  function blankDoc(kind, id, name) {
    return { kind, id, name, bg: Object.assign({}, BG0), strokes: [], byId: new Map(), texts: new Map(), images: new Map(), markers: [],
      live: false, ro: false, undo: [], redo: [], alias: new Map(), real: new Map(), nextTmp: -1, view: null, start: null, asp: 16 / 9 };
  }
  // an id as it is now: an item put back by Undo gets a new id (alias), a new item on the phone gets the phone's (real)
  function rid(d, id) {
    for (let n = 0; n < 60; n++) {
      if (d.alias.has(id)) id = d.alias.get(id);
      else if (d.real.has(id)) id = d.real.get(id);
      else break;
    }
    return id;
  }
  // an item made again (Undo of a delete, Redo of an add): its old ids, here and on the phone, now mean the new one
  function remake(d, old, nid) {
    if (old == null || old === nid) return;
    const now = rid(d, old);
    d.alias.set(old, nid);
    if (now !== old && now !== nid) d.alias.set(now, nid);
  }
  function freshId(d) {
    if (d.kind === "phone") return d.nextTmp--;
    if (!d.nextId) d.nextId = 1;
    return d.nextId++;
  }

  // ---- strokes (shown only: Desk doesn't draw yet)
  function makeStroke(o) {
    const s = { id: o.id, k: o.k | 0, c: o.c, o: o.o == null ? 255 : o.o, w: o.w, st: !!o.st, d: !!o.d, xs: [], ys: [], q: o.q ? [] : null, ar: !!o.ar, fl: !!o.fl,
      path: new Path2D(), done: false, minx: Infinity, miny: Infinity, maxx: -Infinity, maxy: -Infinity };
    if (o.p) addPts(s, o.p, o.q);
    s.cut = o.cut && o.cut.length >= 3 ? o.cut.map(v => v / 10) : null;
    return s;
  }
  function addPts(s, p, q) {
    if (q && s.q) for (const v of q) s.q.push(v / 100);
    for (let i = 0; i + 1 < p.length; i += 2) {
      const x = p[i] / 10, y = p[i + 1] / 10, n = s.xs.length;
      s.xs.push(x); s.ys.push(y);
      if (x < s.minx) s.minx = x; if (x > s.maxx) s.maxx = x; if (y < s.miny) s.miny = y; if (y > s.maxy) s.maxy = y;
      if (n === 0) s.path.moveTo(x, y);
      else if (s.st) s.path.lineTo(x, y);
      else { const px = s.xs[n - 1], py = s.ys[n - 1]; s.path.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2); }
    }
  }
  function fullPath(s) {
    const n = s.xs.length; if (!n) return null;
    const p = new Path2D(s.path);
    if (n === 1) p.lineTo(s.xs[0] + 0.01, s.ys[0]); else if (!s.st) p.lineTo(s.xs[n - 1], s.ys[n - 1]);
    return p;
  }
  function finish(s) { s.done = true; s.final = fullPath(s); }
  // a line as the phone's edit language has it ({ k, c, o, w, p:[x*10, y*10, …] }): to send, keep, or bring back
  function strokeData(s) {
    const p = []; for (let i = 0; i < s.xs.length; i++) p.push(Math.round(s.xs[i] * 10), Math.round(s.ys[i] * 10));
    const o = { k: s.k, c: s.c, o: s.o, w: s.w, p };
    if (s.st) o.st = 1; if (s.d) o.d = 1; if (s.ar) o.ar = 1; if (s.fl) o.fl = 1;
    if (s.q) o.q = s.q.map(v => Math.round(v * 100));
    return o;
  }
  function insertStroke(d, s) {
    d.byId.set(s.id, s);
    let lo = 0, hi = d.strokes.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (d.strokes[m].id < s.id) lo = m + 1; else hi = m; }
    d.strokes.splice(lo, 0, s);
  }
  function shiftStroke(s, dx, dy) {
    if (s.cut) for (let k = 0; k + 2 < s.cut.length; k += 3) { s.cut[k] += dx; s.cut[k + 1] += dy; }
    const xs = s.xs, ys = s.ys, p = [];
    for (let i = 0; i < xs.length; i++) p.push((xs[i] + dx) * 10, (ys[i] + dy) * 10);
    s.xs = []; s.ys = []; s.path = new Path2D(); s.minx = s.miny = Infinity; s.maxx = s.maxy = -Infinity;
    addPts(s, p); if (s.done) s.final = fullPath(s);
  }

  // ---- text boxes (measured here the way the phone does, so both line up)
  const mctx = document.createElement("canvas").getContext("2d");
  const FONT = 'Roboto, "Segoe UI", system-ui, sans-serif';
  const FONT_FAMILIES = [FONT, 'Georgia, "Times New Roman", serif', 'Consolas, "Courier New", monospace',
    '"Comic Sans MS", "Comic Neue", cursive', '"Segoe Script", "Brush Script MT", cursive', '"Arial Narrow", "Roboto Condensed", sans-serif'];
  const FONT_NAMES = ["Default", "Serif", "Mono", "Casual", "Cursive", "Condensed"];
  const fontsAsked = new Set();
  function ensureFont(n) {
    if (n < 6 || fontsAsked.has(n) || !relay || typeof FontFace === "undefined") return;
    fontsAsked.add(n);
    relay.get("/font/" + n).then(f => f.blob.arrayBuffer()).then(buf => new FontFace("IB" + n, buf).load())
      .then(ff => { document.fonts.add(ff); if (doc) { for (const t of doc.texts.values()) if ((t.fn | 0) === n) layoutText(t); dirty = true; } })
      .catch(() => setTimeout(() => fontsAsked.delete(n), 15000));
  }
  const famOf = n => n >= 6 ? '"IB' + n + '", sans-serif' : FONT_FAMILIES[n] || FONT;
  const fontFor = o => (o.i ? "italic " : "") + (o.b ? "bold " : "") + o.s + "px " + famOf(o.fn | 0);
  function wrapLines(text, maxW, font) {
    mctx.font = font;
    const out = [];
    for (const para of String(text).split("\n")) {
      if (!(maxW > 0)) { out.push(para); continue; }
      let line = "";
      for (const word of para.split(" ")) {
        const t = line ? line + " " + word : word;
        if (mctx.measureText(t).width > maxW && line) { out.push(line); line = word; } else line = t;
      }
      out.push(line);
    }
    return out;
  }
  // lays a text box out: the phone's own lines and size when it sent them (and nothing changed here since)
  function layoutText(o) {
    ensureFont(o.fn | 0);
    if (Array.isArray(o.mx)) { o.lines = []; o.lw = []; if (!o.w) o.w = o.s; if (!o.h) o.h = o.s; return o; }
    const font = fontFor(o);
    o.lines = Array.isArray(o.ln) && o.ln.length ? o.ln : wrapLines(o.t, o.bw, font);
    mctx.font = font;
    o.lw = o.lines.map(l => mctx.measureText(l).width);
    if (!o.phoneSize) {
      o.lh = o.s * 1.17; o.asc = o.s * 0.93;
      o.w = o.bw > 0 ? o.bw : Math.max(o.s * 0.5, ...o.lw);
      o.h = o.lh * o.lines.length;
    }
    return o;
  }
  // a text box from the phone (Protocol.textBody)
  function phoneText(o) {
    return layoutText({ id: o.id, t: o.t || "", x: +o.x, y: +o.y, s: +o.s || 22, c: o.c || "#202124", o: o.o == null ? 255 : o.o, z: o.z == null ? o.id : o.z,
      r: +o.r || 0, b: !!o.b, i: !!o.i, u: !!o.u, k: !!o.k, fn: o.fn | 0, al: o.al | 0, bw: 0, pv: !!o.pv, mx: o.mx, ln: o.ln,
      w: +o.w || 0, h: +o.h || 0, lh: +o.lh || 0, asc: +o.asc || 0, phoneSize: !!(o.w && o.lh), sp: o.sp, ls: o.ls, ly: o.ly });
  }
  // what a text box sends the phone ("s" of a "tx" change)
  const textState = t => ({ t: t.t, x: t.x, y: t.y, s: t.s, c: t.c, o: t.o, b: t.b, i: t.i, u: t.u, k: t.k, fn: t.fn, al: t.al, bw: t.bw || 0, pv: !!t.pv });
  function applyTextState(t, s) {
    const changedText = s.t != null && s.t !== t.t;
    Object.assign(t, s);
    if (changedText || s.bw != null || s.s != null || s.b != null || s.i != null || s.fn != null) { t.ln = null; t.sp = null; t.ly = null; t.phoneSize = false; }
    layoutText(t);
  }

  // ---- pictures
  const picCache = new Map();   // file or draft key -> object URL promise
  function picUrl(d, im) {
    const key = im.key || im.f;
    if (!picCache.has(key)) {
      let p;
      if (im.key) p = idb.get("blobs", im.key).then(b => { if (!b) throw new Error("missing"); return URL.createObjectURL(b); });
      else p = relay ? relay.get("/dk/" + im.f, 120000).then(f => URL.createObjectURL(f.blob)) : Promise.reject(new Error("offline"));
      p.catch(() => setTimeout(() => picCache.delete(key), 4000));
      picCache.set(key, p);
    }
    return picCache.get(key);
  }
  function setImage(d, o) {
    const old = d.images.get(o.id) || {};
    const im = Object.assign(old, o);
    im.z = o.z == null ? o.id : o.z;
    if (!im.el || im.elKey !== (im.key || im.f)) {
      im.el = new Image(); im.elKey = im.key || im.f;
      const el = im.el;
      picUrl(d, im).then(u => { el.onload = () => { dirty = true; }; el.src = u; }).catch(() => {});
    }
    d.images.set(im.id, im);
    return im;
  }
  // a picture from the phone (Protocol imgBody): "/img/<file>"
  function phoneImage(d, o) {
    const f = String(o.src || "").replace(/^\/img\//, "").replace(/\?.*$/, "");
    return setImage(d, { id: o.id, f, x: +o.x, y: +o.y, w: +o.w, h: +o.h, z: o.z, rot: +o.rot || 0, al: o.al == null ? 255 : o.al, cr: o.cr || [0, 0, 1, 1] });
  }

  // ======================================================================== opening and closing notes
  function openPhoneNote(id, view) {
    if (!phone || !phone.ok) { toast("Connect your phone to open its notes."); return; }
    finishEdit();
    wantNote = id; wantView = view || null;
    busy("Opening…");
    if (!send({ t: "dk", op: "open", id })) { busy(); toast("Your phone isn't connected.", true); }
  }
  let wantNote = "", wantView = null, refetch = false;
  function gotDoc(m) {
    busy();
    const same = doc && doc.kind === "phone" && doc.id === m.id;
    if (!same && wantNote !== m.id) return;
    // changes from here still on their way to the phone: this copy may not have them yet, so ask again once they're in
    if (same && (queue.length || sending)) { refetch = true; return; }
    if (same) finishEdit();
    wantNote = "";
    const s = m.snap;
    const d = blankDoc("phone", m.id, m.n);
    if (same) { d.undo = doc.undo; d.redo = doc.redo; d.alias = doc.alias; d.real = doc.real; d.nextTmp = doc.nextTmp; }
    d.bg = Object.assign({}, BG0, s.bg || {});
    for (const o of s.strokes || []) { const st = makeStroke(o); finish(st); insertStroke(d, st); }
    for (const o of s.imgs || []) phoneImage(d, o);
    for (const o of s.texts || []) d.texts.set(o.id, phoneText(o));
    d.live = !!m.live;
    d.asp = m.asp > 0.3 && m.asp < 4 ? m.asp : 16 / 9;
    d.start = Array.isArray(m.start) && m.start.length === 4 ? { x: m.start[0], y: m.start[1], w: m.start[2], h: m.start[3] } : null;
    const keepSel = same ? [...sel].filter(k => d.texts.has(k.id) || d.images.has(k.id)) : [];
    setDoc(d, same ? doc.view : wantView);
    keepSel.forEach(k => sel.add(k));
    if (same) dirty = true;
    renderPhoneList();
  }
  function closeDoc() {
    finishEdit();
    if (doc && doc.kind === "phone") send({ t: "dk", op: "close" });
    doc = null; sel.clear();
    $("bar").hidden = true; $("style").hidden = true; $("hello").hidden = false;
    dirty = true; renderPhoneList(); renderDrafts();
  }
  function setDoc(d, view) {
    doc = d; sel.clear();
    renderCurNote();
    $("hello").hidden = true; $("bar").hidden = false;
    $("title").textContent = d.name;
    whereText();
    setReadOnly(d.kind === "phone" && !(phone && phone.ok));
    updateUndo();
    resize();
    if (view) { d.view = view; setView(view); } else fitAll();
    if (!LS.getItem("desk.seenMoveHint")) $("hint").hidden = false;
    renderDrafts();
  }
  function whereText() {
    if (!doc) return;
    $("where").textContent = doc.kind === "draft" ? "On this computer" : doc.live ? "On your phone · open there too" : "On your phone";
  }
  function setReadOnly(on) {
    if (!doc) return;
    doc.ro = on;
    for (const id of ["toolText", "addPic", "undo", "redo"]) $(id).disabled = on;
    if (on) { finishEdit(); $("where").textContent = "Phone not connected · read only"; } else { whereText(); updateUndo(); }
    styleBar();
  }

  // ---- what the phone sends while its note is open there too (the big-screen messages, see viewer.html)
  function live(m) {
    const d = doc;
    switch (m.t) {
      case "s": { const s = makeStroke(m); insertStroke(d, s); break; }
      case "p": { const s = d.byId.get(m.id); if (s) addPts(s, m.p, m.q); break; }
      case "e": { const s = d.byId.get(m.id); if (s) finish(s); break; }
      case "a": for (const o of m.strokes || []) { const s = makeStroke(o); finish(s); insertStroke(d, s); } break;
      case "d": { const set = new Set(m.ids || []); set.forEach(id => d.byId.delete(id)); d.strokes = d.strokes.filter(s => !set.has(s.id)); break; }
      case "r": { const s = d.byId.get(m.id); if (s) { s.xs = []; s.ys = []; s.path = new Path2D(); s.minx = s.miny = Infinity; s.maxx = s.maxy = -Infinity; addPts(s, m.p); if (s.done) s.final = fullPath(s); } break; }
      case "ct": { const s = d.byId.get(m.id); if (s) s.cut = m.cut && m.cut.length >= 3 ? m.cut.map(v => v / 10) : null; break; }
      case "cta": { const s = d.byId.get(m.id); if (s && m.cut) { s.cut = (s.cut || []).concat(m.cut.map(v => v / 10)); } break; }
      case "ta": {
        const t = d.texts.get(m.text.id);
        if (t && editing && editing.t === t) break;   // being typed in here: this box's copy wins until it's done
        d.texts.set(m.text.id, phoneText(m.text)); break;
      }
      case "td": d.texts.delete(m.id); dropSel(m.id); break;
      case "ia": {
        const was = d.images.get(m.img.id), ox = was ? was.x : 0, oy = was ? was.y : 0;
        const im = phoneImage(d, m.img);
        if (was && im) slide(im, ox - im.x, oy - im.y);
        break;
      }
      case "id": d.images.delete(m.id); dropSel(m.id); break;
      case "mv": {
        for (const id of m.s || []) { const s = d.byId.get(id); if (s) shiftStroke(s, m.dx, m.dy); }
        for (const id of m.i || []) { const im = d.images.get(id); if (im) { im.x += m.dx; im.y += m.dy; slide(im, -m.dx, -m.dy); } }
        for (const id of m.x || []) { const t = d.texts.get(id); if (t) { t.x += m.dx; t.y += m.dy; slide(t, -m.dx, -m.dy); } }
        break;
      }
      case "bg": d.bg = Object.assign({}, BG0, m.bg); break;
      default: return;
    }
    dirty = true;
  }
  function dropSel(id) { for (const k of [...sel]) if (k.id === id) sel.delete(k); styleBar(); }

  // ======================================================================== changes (both kinds of note)
  // A change is a list of steps in the phone's own language (see DeskHost.edit): tx, rm, mv, img, ii. Each is done here
  // at once, then sent to the phone (phone notes) or saved in this browser (lessons here). Undo does the opposite steps.
  function apply(d, steps) {
    const out = [];
    for (const a of steps) {
      if (a.k === "tx") {
        if (a.id) {   // a change to a box that's there (gone meanwhile: nothing to do)
          const id = rid(d, a.id), t = d.texts.get(id);
          if (t) { applyTextState(t, a.s); out.push({ k: "tx", id, s: a.s }); }
          continue;
        }
        // a new box (or one Undo or Redo brings back): a new id here; its old ones now mean this one
        const nid = freshId(d);
        remake(d, a.tmp, nid);
        if (a.tmp == null) a.tmp = nid;
        const nt = { id: nid, z: d.kind === "draft" ? nid : 1e15 + Math.abs(nid), t: "", x: 0, y: 0, s: 22, c: "#202124", o: 255, b: false, i: false, u: false, k: false, fn: 0, al: 0, bw: 0, pv: false };
        applyTextState(nt, a.s);
        d.texts.set(nid, nt);
        out.push({ k: "tx", id: 0, tmp: nid, s: textState(nt) });
      } else if (a.k === "rm") {
        const x = (a.x || []).map(i => rid(d, i)).filter(i => d.texts.has(i)), im = (a.i || []).map(i => rid(d, i)).filter(i => d.images.has(i));
        const sx = (a.s || []).map(i => rid(d, i)).filter(i => d.byId.has(i));
        x.forEach(i => { d.texts.delete(i); dropSel(i); }); im.forEach(i => { d.images.delete(i); dropSel(i); });
        if (sx.length) { const set = new Set(sx); set.forEach(i => d.byId.delete(i)); d.strokes = d.strokes.filter(s => !set.has(s.id)); }
        if (x.length || im.length || sx.length) out.push({ k: "rm", x, i: im, s: sx });
      } else if (a.k === "st") {   // a line drawn here (or one Undo brings back)
        const nid = freshId(d);
        remake(d, a.tmp, nid);
        if (a.tmp == null) a.tmp = nid;
        const s = makeStroke(Object.assign({}, a.s, { id: nid })); finish(s); insertStroke(d, s);
        out.push({ k: "st", tmp: nid, s: a.s });
      } else if (a.k === "mv") {
        const x = (a.x || []).map(i => rid(d, i)).filter(i => d.texts.has(i)), im = (a.i || []).map(i => rid(d, i)).filter(i => d.images.has(i));
        x.forEach(i => { const t = d.texts.get(i); t.x += a.dx; t.y += a.dy; }); im.forEach(i => { const m = d.images.get(i); m.x += a.dx; m.y += a.dy; });
        if (x.length || im.length) out.push({ k: "mv", x, i: im, dx: a.dx, dy: a.dy });
      } else if (a.k === "img") {
        const nid = freshId(d);
        remake(d, a.tmp, nid);
        if (a.tmp == null) a.tmp = nid;
        setImage(d, { id: nid, f: a.f, key: a.key, x: a.x, y: a.y, w: a.w, h: a.h, z: d.kind === "draft" ? nid : 1e15 + Math.abs(nid), ps: a.ps || 0, pn: a.pn || 0, nw: a.nw, nh: a.nh });
        out.push({ k: "img", tmp: nid, f: a.f, x: a.x, y: a.y, w: a.w, h: a.h, ps: a.ps || 0, pn: a.pn || 0 });
      } else if (a.k === "bg") {
        d.bg = Object.assign({}, d.bg, a.b);
        out.push({ k: "bg", b: a.b });
      } else if (a.k === "start") {
        d.start = a.r ? { x: a.r[0], y: a.r[1], w: a.r[2], h: a.r[3] } : null;
        if (!d.start) dropSel(0);
        out.push({ k: "start", r: a.r || null });
      } else if (a.k === "ii") {
        const id = rid(d, a.id), m = d.images.get(id);
        if (!m) continue;
        Object.assign(m, { x: a.x, y: a.y, w: a.w, h: a.h });
        out.push({ k: "ii", id, x: a.x, y: a.y, w: a.w, h: a.h });
      }
    }
    dirty = true;
    return out;
  }
  // the steps that take [steps] back, worked out before they're done
  function inverse(d, steps) {
    const inv = [];
    for (const a of steps) {
      if (a.k === "tx") {
        const t = a.id ? d.texts.get(rid(d, a.id)) : null;
        if (t) { const back = {}; for (const k in a.s) back[k] = t[k]; inv.unshift({ k: "tx", id: t.id, s: back }); }
        else inv.unshift({ k: "rm", x: [], i: [], refT: a });   // filled in once it has its id (below)
      } else if (a.k === "rm") {
        const back = [];
        for (const i of a.x || []) { const t = d.texts.get(rid(d, i)); if (t) back.push({ k: "tx", id: 0, tmp: t.id, s: textState(t) }); }
        for (const i of a.i || []) { const m = d.images.get(rid(d, i)); if (m) back.push({ k: "img", tmp: m.id, f: m.f, key: m.key, x: m.x, y: m.y, w: m.w, h: m.h, ps: m.ps, pn: m.pn, nw: m.nw, nh: m.nh }); }
        for (const i of a.s || []) { const s = d.byId.get(rid(d, i)); if (s) back.push({ k: "st", tmp: s.id, s: strokeData(s) }); }
        inv.unshift(...back);
      } else if (a.k === "mv") inv.unshift({ k: "mv", x: a.x, i: a.i, dx: -a.dx, dy: -a.dy });
      else if (a.k === "img") inv.unshift({ k: "rm", x: [], i: [], refI: a });
      else if (a.k === "st") inv.unshift({ k: "rm", x: [], i: [], s: [], refS: a });
      else if (a.k === "ii") { const m = d.images.get(rid(d, a.id)); if (m) inv.unshift({ k: "ii", id: m.id, x: m.x, y: m.y, w: m.w, h: m.h }); }
      else if (a.k === "bg") { const back = {}; for (const k in a.b) back[k] = d.bg[k]; inv.unshift({ k: "bg", b: back }); }
      else if (a.k === "start") inv.unshift({ k: "start", r: startRect(d.start) });
    }
    return inv;
  }
  // a change the person made: done, remembered for Undo, sent or saved
  function change(steps) {
    if (!doc || doc.ro || !steps.length) return;
    const d = doc;
    const inv = inverse(d, steps);
    const sent = apply(d, steps);
    // new items: their Undo removes the id they got just now
    for (const s of inv) {
      if (s.refT) { s.x = [s.refT.tmp]; delete s.refT; }
      if (s.refI) { s.i = [s.refI.tmp]; delete s.refI; }
      if (s.refS) { s.s = [s.refS.tmp]; delete s.refS; }
    }
    d.undo.push({ fwd: steps, inv }); d.redo.length = 0;
    if (d.undo.length > 200) d.undo.shift();
    commit(d, sent);
    updateUndo();
  }
  function undoRedo(back) {
    const d = doc;
    if (!d || d.ro) return;
    finishEdit();
    const e = (back ? d.undo : d.redo).pop();
    if (!e) return;
    const sent = apply(d, back ? e.inv : e.fwd);
    (back ? d.redo : d.undo).push(e);
    commit(d, sent);
    sel.clear(); styleBar(); updateUndo();
  }
  function updateUndo() {
    $("undo").disabled = !doc || doc.ro || !doc.undo.length;
    $("redo").disabled = !doc || doc.ro || !doc.redo.length;
  }
  $("undo").onclick = () => undoRedo(true);
  $("redo").onclick = () => undoRedo(false);

  function commit(d, steps) {
    if (!steps.length) return;
    if (d.kind === "draft") { saveDraftSoon(d); return; }
    queue.push({ d, steps });
    pump();
  }
  // phone notes: one batch at a time, in order, with ids the phone gave earlier filled in
  const queue = [];
  let sending = false;
  async function pump() {
    if (sending) return;
    sending = true;
    try {
      while (queue.length) {
        const { d, steps } = queue[0];
        const a = steps.map(s => {
          const c = Object.assign({}, s);
          if (c.id) c.id = rid(d, c.id);
          const lists = c.k === "rm" || c.k === "mv";   // (a picture's "x" is where it goes, not a list of ids)
          if (lists) { c.x = (c.x || []).map(i => rid(d, i)); c.i = (c.i || []).map(i => rid(d, i)); c.s = (c.s || []).map(i => rid(d, i)); }
          return c;
        }).filter(s => {   // anything still waiting for its id (it was never made) is left out
          if (s.id && s.id < 0) return false;
          if (s.k !== "rm" && s.k !== "mv") return true;
          s.x = s.x.filter(i => i > 0); s.i = s.i.filter(i => i > 0); s.s = s.s.filter(i => i > 0);
          return s.x.length > 0 || s.i.length > 0 || s.s.length > 0;
        });
        if (a.length) {
          const r = await req("edit", { id: d.id, a });
          const ids = r.ids || {};
          for (const tmp in ids) gotId(d, +tmp, ids[tmp]);
        }
        queue.shift();
      }
    } catch (e) {
      queue.length = 0;
      toast((e && e.message) || "Couldn't save that on the phone.", true);
      // the phone's copy is the true one: open it again
      if (doc && doc.kind === "phone" && phone && phone.ok) openPhoneNote(doc.id, doc.view);
    }
    sending = false;
    if (refetch && doc && doc.kind === "phone" && phone && phone.ok) { refetch = false; openPhoneNote(doc.id, doc.view); }
  }
  // the phone's id for something made here: the same object, now under that id (a copy the phone already sent goes)
  function gotId(d, tmp, real) {
    d.real.set(tmp, real);
    if (d === doc) for (const k of sel) if (k.id === tmp) k.id = real;   // still selected under its new id
    const t = d.texts.get(tmp);
    if (t) { d.texts.delete(tmp); const echo = d.texts.get(real); t.id = real; if (echo && echo !== t) { t.z = echo.z; } d.texts.set(real, t); }
    const m = d.images.get(tmp);
    if (m) { d.images.delete(tmp); const echo = d.images.get(real); m.id = real; if (echo && echo !== m) { m.z = echo.z; } d.images.set(real, m); }
    const st = d.byId.get(tmp);   // a line drawn here: under the phone's id now
    if (st) { d.byId.delete(tmp); d.strokes = d.strokes.filter(x => x !== st); if (!d.byId.has(real)) { st.id = real; insertStroke(d, st); } }
    dirty = true;
  }

  // ======================================================================== drawing the page
  const cv = $("cv"), stage = $("stage");
  let ctx = cv.getContext("2d"), exporting = false;   // (export draws the page into a picture with the same code)
  let W = 0, H = 0, dpr = 1, view = { s: 1, x: 0, y: 0 }, dirty = true;
  // How the view was last set: "all" (Fit all), "width" (fit the width) or null (moved or zoomed by hand). When the
  // window changes size (not full screen, a side panel, a smaller laptop window), a fitted view is fitted again and a
  // hand-set one keeps the same spot in the middle, so the note never ends up half off the side.
  let fitted = null;
  function resize() {
    dpr = devicePixelRatio || 1;
    const r = stage.getBoundingClientRect();
    const oldW = W, oldH = H;
    W = r.width; H = r.height;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); cv.style.width = W + "px"; cv.style.height = H + "px";
    dirty = true;
    if (!doc || !oldW || !oldH || (W === oldW && H === oldH) || !W || !H) return;
    if (fitted === "all") fitAll();
    else if (fitted === "width") fitWidth();
    else { const f = fitted; setView({ s: view.s, x: view.x + (W - oldW) / 2, y: view.y + (H - oldH) / 2 }); fitted = f; }
  }
  new ResizeObserver(resize).observe(stage);
  function setView(v) { fitted = null; view = { s: clamp(v.s, 0.05, 8), x: v.x, y: v.y }; if (doc) doc.view = view; $("zoomv").textContent = Math.round(view.s * 100) + "%"; dirty = true; placeEdit(); }
  function contentRect() {
    const d = doc;
    if (d.bg.pm) return { l: 0, t: 0, r: d.bg.pw, b: d.bg.pc * (d.bg.ph + 28) - 28 };
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    const add = (a, bb, c, e) => { l = Math.min(l, a); t = Math.min(t, bb); r = Math.max(r, c); b = Math.max(b, e); };
    for (const s of d.strokes) add(s.minx, s.miny, s.maxx, s.maxy);
    for (const m of d.images.values()) add(m.x, m.y, m.x + m.w, m.y + m.h);
    for (const x of d.texts.values()) add(x.x, x.y, x.x + x.w, x.y + x.h);
    if (!isFinite(l)) return { l: 0, t: 0, r: 800, b: 600 };
    return { l, t, r: Math.max(r, l + 600), b };
  }
  function fitWidth() {
    if (!doc) return;
    const c = contentRect();
    const s = clamp((W - 60) / Math.max(200, c.r - c.l), 0.1, 2);
    setView({ s, x: (W - (c.r - c.l) * s) / 2 - c.l * s, y: 24 - Math.min(c.t, 0) * s });
    fitted = "width";
  }
  /** Fit all: everything on the note (writing, text, pictures; an empty note: its first page or a blank area) fits in
   *  the window, centred. The way back when you're lost on the page. */
  function fitAll() {
    if (!doc) return;
    const d = doc;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    const add = (a, bb, c, e) => { l = Math.min(l, a); t = Math.min(t, bb); r = Math.max(r, c); b = Math.max(b, e); };
    for (const st of d.strokes) add(st.minx, st.miny, st.maxx, st.maxy);
    for (const m of d.images.values()) add(m.x, m.y, m.x + m.w, m.y + m.h);
    for (const x of d.texts.values()) add(x.x, x.y, x.x + x.w, x.y + x.h);
    if (!isFinite(l)) { if (d.bg.pm) { l = 0; t = 0; r = d.bg.pw; b = d.bg.ph; } else { l = 0; t = 0; r = 800; b = 600; } }
    else if (d.bg.pm) { l = Math.min(l, 0); r = Math.max(r, d.bg.pw); }   // pages: the whole paper width
    const cw = Math.max(120, r - l), ch = Math.max(120, b - t), pad = 28;
    const s = clamp(Math.min((W - 2 * pad) / cw, (H - 2 * pad) / ch), 0.05, 2);
    setView({ s, x: (W - cw * s) / 2 - l * s, y: (H - ch * s) / 2 - t * s });
    fitted = "all";
  }
  function zoomAt(f, cx, cy) {
    const s = clamp(view.s * f, 0.05, 8); const k = s / view.s;
    setView({ s, x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k });
  }
  const toWorld = (px, py) => ({ x: (px - view.x) / view.s, y: (py - view.y) / view.s });

  function drawPage() {
    const d = doc, bg = d.bg;
    const vw = { l: -view.x / view.s, t: -view.y / view.s, r: (W - view.x) / view.s, b: (H - view.y) / view.s };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (bg.pm) {
      ctx.fillStyle = "#2b3441"; ctx.fillRect(0, 0, W, H);
      const gap = 28, first = Math.max(0, Math.floor(vw.t / (bg.ph + gap))), last = Math.min(bg.pc - 1, Math.floor(vw.b / (bg.ph + gap)));
      for (let i = first; i <= last; i++) {
        const top = i * (bg.ph + gap);
        const x = view.x, y = top * view.s + view.y, w = bg.pw * view.s, h = bg.ph * view.s;
        ctx.fillStyle = "rgba(0,0,0,.3)"; ctx.fillRect(x + 3, y + 3, w, h);
        ctx.fillStyle = bg.paper || "#fff"; ctx.fillRect(x, y, w, h);
        ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip(); pattern(vw); ctx.restore();
      }
    } else { ctx.fillStyle = bg.paper || "#fff"; ctx.fillRect(0, 0, W, H); pattern(vw); }
    ctx.setTransform(dpr * view.s, 0, 0, dpr * view.s, dpr * view.x, dpr * view.y);
    drawItems(vw);
    drawStart();
    drawFind();
    drawBigScreen();
    drawPhoneBox();
    drawSelection();
    if (inkNow) drawStroke(inkNow);
    drawLaser();
  }
  // ---- Phone view: an outline of what the phone shows, when this is the note open on the phone
  let phoneVp = null;
  const PB_COLORS = ["#9c27b0", "#2196f3", "#4caf50", "#ff9800", "#f44336", "#e91e63", "#00bcd4", "#212121"];
  const pbox = (() => { const d0 = { on: true, color: "#9c27b0", op: 80, follow: false, bs: true }; try { return Object.assign(d0, JSON.parse(LS.getItem("desk.pbox") || "{}")); } catch (_) { return d0; } })();
  let phoneTag = null, bsTag = null, bsHandle = null;   // where the outlines' labels and the big screen's resize handle are (note units)
  const onPhoneNote = () => !!(doc && doc.kind === "phone" && phone && phone.ok && doc.id === phone.cur);
  const pboxShown = () => pbox.on && !exporting && !!phoneVp && onPhoneNote() && phoneVp.id === phone.cur;
  // Follow my phone: this page shows what the phone shows; "Go to my phone" (or a click on its label) once
  function goToPhone(v = phoneVp) {
    if (!v || !W || !H || v.w <= 0 || v.h <= 0) return;
    const s = clamp(Math.min(W / v.w, H / v.h) * 0.9, 0.05, 8);
    setView({ s, x: W / 2 - (v.x + v.w / 2) * s, y: H / 2 - (v.y + v.h / 2) * s });
  }
  function stopFollowing() { if (!pbox.follow) return; pbox.follow = false; savePbox(); pboxUi(); toast("Stopped following your phone."); }
  // ---- smooth motion. Moves from the phone come through the internet in uneven bursts (the relay bundles them), so
  // the outlines, Follow my phone, and pictures / text the phone moves glide to where they're going instead of jumping
  const shown = { p: null, b: null };
  let smoothAt = 0;
  function glide(cur, tgt, k) {
    if (!tgt) return null;
    if (!cur) return { x: tgt.x, y: tgt.y, w: tgt.w, h: tgt.h };
    return { x: cur.x + (tgt.x - cur.x) * k, y: cur.y + (tgt.y - cur.y) * k, w: cur.w + (tgt.w - cur.w) * k, h: cur.h + (tgt.h - cur.h) * k };
  }
  const near = (a, b) => !a || !b || (Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.w - b.w) + Math.abs(a.h - b.h)) * view.s < 0.3;
  function smoothStep() {
    const now = performance.now(), dt = Math.min(100, smoothAt ? now - smoothAt : 16); smoothAt = now;
    const k = 1 - Math.exp(-dt / 55);   // about 55 ms to catch up: smooth, but never far behind
    shown.p = near(shown.p, phoneVp) ? (phoneVp && { x: phoneVp.x, y: phoneVp.y, w: phoneVp.w, h: phoneVp.h }) : glide(shown.p, phoneVp, k);
    shown.b = (drag && drag.kind === "bs") || near(shown.b, bsVp) ? (bsVp && { x: bsVp.x, y: bsVp.y, w: bsVp.w, h: bsVp.h }) : glide(shown.b, bsVp, k);
    if (!near(shown.p, phoneVp) || !near(shown.b, bsVp)) dirty = true;
    if (pbox.follow && onPhoneNote() && !drag && shown.p) {
      const v = shown.p, s = clamp(Math.min(W / v.w, H / v.h) * 0.9, 0.05, 8), x = W / 2 - (v.x + v.w / 2) * s, y = H / 2 - (v.y + v.h / 2) * s;
      if (Math.abs(view.s - s) > 1e-4 || Math.abs(view.x - x) > 0.2 || Math.abs(view.y - y) > 0.2) goToPhone(v);
    }
  }
  // a picture or text box the phone moved: drawn where it was, sliding to where it is, over ~80 ms
  function slide(o, dx, dy) {
    if (!o || Math.abs(dx) + Math.abs(dy) < 1e-3) return;
    const c = slideOff(o);
    o.sl = { x: c.x + dx, y: c.y + dy, t: performance.now() };
    dirty = true;
  }
  function slideOff(o) {
    const s = o.sl; if (!s) return { x: 0, y: 0 };
    const f = 1 - (performance.now() - s.t) / 80;
    if (f <= 0) { o.sl = null; return { x: 0, y: 0 }; }
    dirty = true;
    const e = f * f;
    return { x: s.x * e, y: s.y * e };
  }
  // ---- the big screen: its area as a frame; drag its label to move it, its corner to resize it (like Move monitor)
  let bsVp = null, bsSentAt = 0;
  const BS_COLOR = "#ff9800";
  function drawBigScreen() {
    bsTag = bsHandle = null;
    if (!pbox.bs || exporting || !bsVp || !onPhoneNote()) return;
    const v = shown.b || bsVp, fs = 12 / view.s, pad = 5 / view.s, hs = 10 / view.s;
    ctx.save();
    ctx.strokeStyle = BS_COLOR; ctx.lineWidth = 2.5 / view.s; ctx.setLineDash([]);
    ctx.strokeRect(v.x, v.y, v.w, v.h);
    const label = "Big screen  ✥ drag";
    ctx.font = "600 " + fs + "px system-ui, sans-serif";
    const tw = ctx.measureText(label).width;
    const lx = v.x + v.w - tw - pad * 2, ly = v.y - fs - pad * 2;
    ctx.fillStyle = BS_COLOR; ctx.fillRect(lx, ly, tw + pad * 2, fs + pad * 2);
    bsTag = { l: lx, t: ly, r: lx + tw + pad * 2, b: v.y };
    ctx.fillStyle = "#1a1a1a"; ctx.textBaseline = "top"; ctx.fillText(label, lx + pad, ly + pad);
    ctx.fillStyle = BS_COLOR; ctx.fillRect(v.x + v.w - hs / 2, v.y + v.h - hs / 2, hs, hs);
    bsHandle = { l: v.x + v.w - hs, t: v.y + v.h - hs, r: v.x + v.w + hs, b: v.y + v.h + hs };
    ctx.restore();
  }
  function sendBigScreen(r, last) {
    const now = Date.now();
    if (!last && now - bsSentAt < 16) return;   // about every frame: the phone passes it on at once
    bsSentAt = now;
    send({ t: "dk", op: "mon", r, last: !!last });
  }
  const inBox = (b, p) => !!b && p.x >= b.l && p.x <= b.r && p.y >= b.t && p.y <= b.b;
  // ---- laser pointer: shows here and on the big screen (through the phone)
  let laserPt = null, laserSentAt = 0;
  function laserAt(p) {
    laserPt = { x: p.x, y: p.y, at: Date.now(), up: false }; dirty = true;
    const now = Date.now();
    if (now - laserSentAt >= 30 && onPhoneNote()) { laserSentAt = now; send({ t: "dk", op: "lz", x: p.x, y: p.y }); }
  }
  function laserUp() { if (laserPt) { laserPt.up = true; laserPt.at = Date.now(); dirty = true; } if (onPhoneNote()) send({ t: "dk", op: "lz", up: true, x: 0, y: 0 }); }
  function drawLaser() {
    if (!laserPt || exporting) return;
    const age = laserPt.up ? Date.now() - laserPt.at : 0;
    if (age > 500) { laserPt = null; return; }
    const a = 1 - age / 500, r = 7 / view.s;
    ctx.save();
    ctx.globalAlpha = 0.35 * a; ctx.fillStyle = "#ff3b30"; ctx.beginPath(); ctx.arc(laserPt.x, laserPt.y, r * 2.2, 0, 6.3); ctx.fill();
    ctx.globalAlpha = a; ctx.beginPath(); ctx.arc(laserPt.x, laserPt.y, r, 0, 6.3); ctx.fill();
    ctx.restore();
    if (laserPt.up) dirty = true;   // keep fading
  }
  // ---- Find in note: typed text in this note
  let find = { q: "", hits: [], at: -1 };
  function drawFind() {
    if (!find.hits.length || exporting || $("findBar").hidden) return;
    ctx.save();
    find.hits.forEach((id, i) => {
      const t = doc.texts.get(id); if (!t) return;
      const pad = 3 / view.s;
      ctx.fillStyle = i === find.at ? "rgba(255,152,0,.35)" : "rgba(255,235,59,.35)";
      ctx.fillRect(t.x - pad, t.y - pad, t.w + pad * 2, t.h + pad * 2);
      if (i === find.at) { ctx.strokeStyle = "#ff9800"; ctx.lineWidth = 2 / view.s; ctx.strokeRect(t.x - pad, t.y - pad, t.w + pad * 2, t.h + pad * 2); }
    });
    ctx.restore();
  }
  function savePbox() { LS.setItem("desk.pbox", JSON.stringify(pbox)); }
  function drawPhoneBox() {
    phoneTag = null;
    if (!pboxShown()) return;
    const v = shown.p || phoneVp;
    ctx.save();
    ctx.globalAlpha = pbox.op / 100;
    ctx.fillStyle = pbox.color; ctx.globalAlpha = pbox.op / 100 * 0.08; ctx.fillRect(v.x, v.y, v.w, v.h);
    ctx.globalAlpha = pbox.op / 100;
    ctx.strokeStyle = pbox.color; ctx.lineWidth = 3 / view.s; ctx.strokeRect(v.x, v.y, v.w, v.h);
    const fs = 12 / view.s, label = "Your phone";
    ctx.font = "600 " + fs + "px system-ui, sans-serif";
    const tw = ctx.measureText(label).width, pad = 5 / view.s;
    ctx.fillRect(v.x, v.y - fs - pad * 2, tw + pad * 2, fs + pad * 2);
    phoneTag = { l: v.x, t: v.y - fs - pad * 2, r: v.x + tw + pad * 2, b: v.y };
    ctx.globalAlpha = 1; ctx.fillStyle = "#fff"; ctx.textBaseline = "top";
    ctx.fillText(label, v.x + pad, v.y - fs - pad);
    ctx.restore();
  }
  function pboxUi() {
    $("pbox").setAttribute("aria-pressed", String(pbox.on));
    $("pboxMenu").style.color = pbox.on ? pbox.color : "";
    const box = $("pboxColors"); box.innerHTML = "";
    for (const c of PB_COLORS) {
      const b = document.createElement("button"); b.style.background = c; b.title = c; b.setAttribute("aria-pressed", String(c === pbox.color));
      b.onclick = () => { pbox.color = c; pbox.on = true; savePbox(); pboxUi(); dirty = true; };
      box.appendChild(b);
    }
    $("pboxOp").value = pbox.op; $("pboxOpV").textContent = pbox.op + "%";
    $("pboxFollow").checked = !!pbox.follow; $("pboxBs").checked = !!pbox.bs;
  }
  $("pboxFollow").onchange = () => { pbox.follow = $("pboxFollow").checked; if (pbox.follow) { pbox.on = true; goToPhone(); } savePbox(); pboxUi(); dirty = true; };
  $("pboxBs").onchange = () => { pbox.bs = $("pboxBs").checked; savePbox(); dirty = true; };
  $("pboxGo").onclick = () => { if (!phoneVp || !onPhoneNote()) { toast("Open this note on your phone to see where it is."); return; } goToPhone(); $("pboxPop").hidden = true; };
  $("pbox").onclick = () => { pbox.on = !pbox.on; savePbox(); pboxUi(); dirty = true; };
  $("pboxMenu").onclick = e => {
    e.stopPropagation();
    const p = $("pboxPop");
    if (!p.hidden) { p.hidden = true; return; }
    pboxUi(); p.hidden = false;
    const r = $("pboxMenu").getBoundingClientRect();
    p.style.top = (r.bottom + 6) + "px"; p.style.left = Math.max(8, Math.min(r.right - 230, innerWidth - 240)) + "px";
  };
  $("pboxOp").oninput = () => { pbox.op = +$("pboxOp").value; pbox.on = true; savePbox(); $("pboxOpV").textContent = pbox.op + "%"; $("pbox").setAttribute("aria-pressed", "true"); dirty = true; };
  document.addEventListener("pointerdown", e => { const p = $("pboxPop"); if (!p.hidden && !p.contains(e.target) && !e.target.closest("#pboxMenu")) p.hidden = true; });
  pboxUi();
  function pattern(vw) {
    const bg = doc.bg; if (!bg.type) return;
    let step = bg.sp; while (step * view.s < 6) step *= 2;
    ctx.save(); ctx.globalAlpha = bg.op; ctx.strokeStyle = bg.c; ctx.fillStyle = bg.c; ctx.lineWidth = 1; ctx.beginPath();
    const hl = () => { for (let y = Math.floor(vw.t / step) * step; y <= vw.b; y += step) { const sy = Math.round(y * view.s + view.y) + 0.5; ctx.moveTo(0, sy); ctx.lineTo(W, sy); } };
    const vl = st => { for (let x = Math.floor(vw.l / st) * st; x <= vw.r; x += st) { const sx = Math.round(x * view.s + view.x) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, H); } };
    if (bg.type === 1 || bg.type === 6) hl();
    if (bg.type === 2 || bg.type === 4) { hl(); vl(step); }
    ctx.stroke();
    if (bg.type === 3) {
      for (let y = Math.floor(vw.t / step) * step; y <= vw.b; y += step) for (let x = Math.floor(vw.l / step) * step; x <= vw.r; x += step) {
        ctx.moveTo(x * view.s + view.x + 1.4, y * view.s + view.y); ctx.arc(x * view.s + view.x, y * view.s + view.y, 1.4, 0, 6.3);
      }
      ctx.fill();
    }
    ctx.restore();
  }
  function strokeStyle(s) {
    ctx.strokeStyle = s.c; ctx.lineWidth = s.w;
    ctx.lineCap = s.k === 5 ? "square" : "round"; ctx.lineJoin = s.k === 5 ? "bevel" : "round";
    ctx.globalAlpha = s.k === 1 ? 0.353 : (s.o / 255) * (s.k === 4 ? 0.72 : s.k === 5 ? 0.88 : 1);
    ctx.setLineDash(s.d ? [s.w * 2.2 + 3, s.w * 2.2 + 3] : []);
  }
  function drawStroke(s) {
    if (s.cut) {
      ctx.save();
      for (let k = 0; k + 2 < s.cut.length; k += 3) {
        const p = new Path2D();
        p.rect(s.minx - s.w - 1e4, s.miny - s.w - 1e4, (s.maxx - s.minx) + 2e4, (s.maxy - s.miny) + 2e4);
        p.arc(s.cut[k], s.cut[k + 1], s.cut[k + 2], 0, Math.PI * 2, true);
        ctx.clip(p);
      }
    }
    if (s.q && s.q.length) {
      strokeStyle(s); ctx.setLineDash([]);
      const n = s.xs.length;
      if (n === 1) { ctx.lineWidth = s.w * s.q[0]; ctx.beginPath(); ctx.moveTo(s.xs[0], s.ys[0]); ctx.lineTo(s.xs[0] + 0.01, s.ys[0]); ctx.stroke(); }
      else {
        let cur = -1;
        for (let i = 1; i < n; i++) {
          const w = Math.round(((s.q[i - 1] ?? 1) + (s.q[i] ?? 1)) * 8) / 16 * s.w;
          if (w !== cur) { if (cur >= 0) ctx.stroke(); ctx.lineWidth = cur = w; ctx.beginPath(); ctx.moveTo(s.xs[i - 1], s.ys[i - 1]); }
          ctx.lineTo(s.xs[i], s.ys[i]);
        }
        ctx.stroke();
      }
    } else if (s.ar && s.xs.length >= 5) {
      strokeStyle(s); ctx.lineCap = "butt";
      ctx.beginPath(); ctx.moveTo(s.xs[0], s.ys[0]); ctx.lineTo(s.xs[1], s.ys[1]); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = s.c; ctx.lineWidth = s.w * 0.4;
      ctx.beginPath(); ctx.moveTo(s.xs[2], s.ys[2]); ctx.lineTo(s.xs[3], s.ys[3]); ctx.lineTo(s.xs[4], s.ys[4]); ctx.closePath(); ctx.fill(); ctx.stroke();
    } else {
      const p = s.done ? s.final : fullPath(s);
      if (p) { strokeStyle(s); if (s.fl) { ctx.fillStyle = s.c; ctx.fill(p); } ctx.stroke(p); }
    }
    if (s.cut) ctx.restore();
    ctx.globalAlpha = 1; ctx.setLineDash([]);
  }
  function drawImage(m) {
    ctx.save();
    if (m.sl && !exporting) { const o = slideOff(m); ctx.translate(o.x, o.y); }
    ctx.translate(m.x + m.w / 2, m.y + m.h / 2);
    if (m.rot) ctx.rotate(m.rot * Math.PI / 180);
    const l = -m.w / 2, t = -m.h / 2;
    if (m.el && m.el.complete && m.el.naturalWidth) {
      ctx.globalAlpha = (m.al == null ? 255 : m.al) / 255;
      const nw = m.el.naturalWidth, nh = m.el.naturalHeight, cr = m.cr || [0, 0, 1, 1];
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(m.el, cr[0] * nw, cr[1] * nh, Math.max(1, (cr[2] - cr[0]) * nw), Math.max(1, (cr[3] - cr[1]) * nh), l, t, m.w, m.h);
    } else { ctx.fillStyle = "#eef1f4"; ctx.fillRect(l, t, m.w, m.h); ctx.strokeStyle = "#c9d1db"; ctx.lineWidth = 1 / view.s; ctx.strokeRect(l, t, m.w, m.h); }
    ctx.restore(); ctx.globalAlpha = 1;
  }
  function drawText(o) {
    if (editing && editing.t === o && !exporting) return;   // the editor box shows it while typing
    if (o.pv && exporting) return;   // private notes stay out of exported files
    ctx.save();
    if (o.sl && !exporting) { const so = slideOff(o); ctx.translate(so.x, so.y); }
    if (o.r) { const cx = o.x + o.w / 2, cy = o.y + o.h / 2; ctx.translate(cx, cy); ctx.rotate(o.r * Math.PI / 180); ctx.translate(-cx, -cy); }
    if (o.pv) {   // a private note: a soft yellow card, as on the phone
      const pad = o.s * 0.3;
      ctx.fillStyle = "rgba(255,193,7,.25)";
      if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(o.x - pad, o.y - pad, o.w + pad * 2, o.h + pad * 2, pad); ctx.fill(); } else ctx.fillRect(o.x - pad, o.y - pad, o.w + pad * 2, o.h + pad * 2);
      ctx.font = "600 " + Math.max(8, o.s * 0.42) + "px " + FONT; ctx.fillStyle = "#b28704"; ctx.textBaseline = "bottom";
      ctx.fillText("PRIVATE", o.x - pad, o.y - pad - 2);
    }
    ctx.globalAlpha = (o.o == null ? 255 : o.o) / 255; ctx.fillStyle = o.c; ctx.strokeStyle = o.c; ctx.font = fontFor(o); ctx.textBaseline = "alphabetic";
    ctx.lineWidth = Math.max(1, o.s * 0.06);
    if (Array.isArray(o.mx)) {
      const fam = famOf(o.fn | 0);
      ctx.lineCap = "round"; ctx.lineJoin = "round";
      for (const p of o.mx) {
        if (p[0] === "t") { ctx.font = p[4] + "px " + fam; ctx.fillText(p[1], o.x + p[2], o.y + p[3]); }
        else if (p[0] === "l") { ctx.lineWidth = p[5]; ctx.beginPath(); ctx.moveTo(o.x + p[1], o.y + p[2]); ctx.lineTo(o.x + p[3], o.y + p[4]); ctx.stroke(); }
        else if (p[0] === "p") { ctx.lineWidth = p[1]; ctx.beginPath(); ctx.moveTo(o.x + p[2], o.y + p[3]); for (let k = 4; k + 1 < p.length; k += 2) ctx.lineTo(o.x + p[k], o.y + p[k + 1]); ctx.stroke(); }
      }
    } else {
      // typed notes from the phone: each line's baseline (headings and pictures make lines different heights),
      // headings bigger and bold, and a picture's place-holder character (U+FFFC) not drawn (the picture is)
      const HEAD = [1, 1.7, 1.4, 1.18];
      const headOf = i => {
        if (!Array.isArray(o.sp) || !Array.isArray(o.ls)) return 0;
        const at = o.ls[i] | 0;
        for (const s of o.sp) if (s[2] === 6 && at >= s[0] && at < s[1]) return s[3] | 0;
        return 0;
      };
      o.lines.forEach((line, i) => {
        const lw = o.lw[i];
        const x = o.x + (o.al === 1 ? (o.w - lw) / 2 : o.al === 2 ? o.w - lw : 0);
        const y = o.y + (Array.isArray(o.ly) && o.ly[i] != null ? o.ly[i] : o.asc + i * o.lh);
        const hl = headOf(i);
        if (hl) ctx.font = fontFor(Object.assign({}, o, { b: true, s: o.s * (HEAD[hl] || 1) }));
        // font backgrounds (span kind 7, s[3] = colour): solid behind the words, like the phone
        if (Array.isArray(o.sp) && Array.isArray(o.ls)) {
          const at = o.ls[i] | 0, end = at + line.length, sz = hl ? o.s * (HEAD[hl] || 1) : o.s;
          for (const s of o.sp) if (s[2] === 7 && s[1] > at && s[0] < end) {
            const a = Math.max(s[0], at) - at, b = Math.min(s[1], end) - at;
            const x0 = x + ctx.measureText(line.slice(0, a).replace(/\uFFFC/g, "")).width;
            const w = ctx.measureText(line.slice(a, b).replace(/\uFFFC/g, "")).width;
            const keep = ctx.fillStyle;
            ctx.fillStyle = "#" + ((s[3] >>> 0) & 0xFFFFFF).toString(16).padStart(6, "0");
            ctx.fillRect(x0, y - sz * 0.93, w, sz * 1.17);
            ctx.fillStyle = keep;
          }
        }
        ctx.fillText(line.replace(/\uFFFC/g, ""), x, y);
        if (hl) ctx.font = fontFor(o);
        if (o.u && lw) { ctx.beginPath(); ctx.moveTo(x, y + o.s * 0.11); ctx.lineTo(x + lw, y + o.s * 0.11); ctx.stroke(); }
        if (o.k && lw) { ctx.beginPath(); ctx.moveTo(x, y - o.s * 0.3); ctx.lineTo(x + lw, y - o.s * 0.3); ctx.stroke(); }
      });
    }
    ctx.restore(); ctx.globalAlpha = 1;
  }
  function drawItems(vw) {
    const d = doc;
    const zOf = o => (o.z == null ? o.id : o.z);
    const out = (b) => b.r < vw.l || b.l > vw.r || b.b < vw.t || b.t > vw.b;
    const ims = [...d.images.values()].sort((a, b) => zOf(a) - zOf(b));
    const txs = [...d.texts.values()].sort((a, b) => zOf(a) - zOf(b));
    let ii = 0, ti = 0;
    const below = z => {
      for (;;) {
        const zi = ii < ims.length ? zOf(ims[ii]) : Infinity, zt = ti < txs.length ? zOf(txs[ti]) : Infinity;
        if (Math.min(zi, zt) >= z) return;
        if (zi <= zt) { const m = ims[ii++]; if (!out({ l: m.x, t: m.y, r: m.x + m.w, b: m.y + m.h }) || m.rot) drawImage(m); }
        else { const t = txs[ti++]; if (!out({ l: t.x - t.s, t: t.y - t.s, r: t.x + t.w + t.s, b: t.y + t.h + t.s }) || t.r) drawText(t); }
      }
    };
    for (const s of d.strokes) {
      if (s.id < 0) continue;
      below(s.id);
      if (!s.hide && !out({ l: s.minx - s.w, t: s.miny - s.w, r: s.maxx + s.w, b: s.maxy + s.w })) drawStroke(s);
    }
    below(Infinity);
    for (const s of d.strokes) if (s.id < 0 && !s.hide) drawStroke(s);   // just drawn here, waiting for the phone's id
  }
  // a selected thing's box: a text box ("t"), a picture ("i") or the Start here frame ("s")
  function boxOf(k) {
    const o = k.kind === "t" ? doc.texts.get(k.id) : k.kind === "i" ? doc.images.get(k.id) : doc.start;
    return o ? { o, l: o.x, t: o.y, r: o.x + o.w, b: o.y + o.h } : null;
  }
  // Start here: where the big screen starts when this note opens (a frame the shape of the big screen)
  function drawStart() {
    const s = doc.start; if (!s || exporting) return;
    ctx.save();
    ctx.fillStyle = "rgba(156,39,176,.06)"; ctx.fillRect(s.x, s.y, s.w, s.h);
    ctx.strokeStyle = "#9c27b0"; ctx.lineWidth = 2.5 / view.s; ctx.setLineDash([10 / view.s, 6 / view.s]);
    ctx.strokeRect(s.x, s.y, s.w, s.h);
    ctx.setLineDash([]);
    const fs = 12 / view.s, label = "▶ Big screen starts here";
    ctx.font = "600 " + fs + "px " + FONT;
    const tw = ctx.measureText(label).width, pad = 6 / view.s;
    ctx.fillStyle = "#9c27b0";
    ctx.fillRect(s.x, s.y - fs - pad * 2, tw + pad * 2, fs + pad * 2);
    ctx.fillStyle = "#fff"; ctx.textBaseline = "middle"; ctx.fillText(label, s.x + pad, s.y - fs / 2 - pad);
    ctx.restore();
  }
  function drawSelection() {
    if (drag && drag.kind === "box") {   // drag-to-select box (Window: solid blue dragging right, dashed green dragging left, like the app)
      const left = drag.win && drag.ex < drag.sx;
      ctx.save(); ctx.fillStyle = left ? "rgba(52,168,83,.1)" : "rgba(33,150,243,.1)"; ctx.strokeStyle = left ? "#34a853" : "#2196f3"; ctx.lineWidth = 1.2 / view.s;
      if (left) ctx.setLineDash([6 / view.s, 4 / view.s]);
      const l = Math.min(drag.sx, drag.ex), t = Math.min(drag.sy, drag.ey), w = Math.abs(drag.ex - drag.sx), h = Math.abs(drag.ey - drag.sy);
      ctx.fillRect(l, t, w, h); ctx.strokeRect(l, t, w, h); ctx.restore();
    }
    if (drag && drag.kind === "lasso" && drag.pts.length > 1) {
      ctx.save(); ctx.fillStyle = "rgba(33,150,243,.08)"; ctx.strokeStyle = "#2196f3"; ctx.lineWidth = 1.5 / view.s; ctx.setLineDash([6 / view.s, 4 / view.s]);
      ctx.beginPath(); drag.pts.forEach((q, i) => i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore();
    }
    if (!sel.size || exporting) return;
    ctx.save();
    ctx.lineWidth = 1.5 / view.s; ctx.strokeStyle = "#2196f3"; ctx.setLineDash([6 / view.s, 4 / view.s]);
    for (const k of sel) {
      const b = boxOf(k); if (!b) continue;
      const pad = 4 / view.s;
      ctx.strokeRect(b.l - pad, b.t - pad, b.r - b.l + pad * 2, b.b - b.t + pad * 2);
    }
    const one = sel.size === 1 ? [...sel][0] : null, b = one && boxOf(one);
    if (b && !doc.ro) {
      ctx.setLineDash([]); ctx.fillStyle = "#fff";
      // the corner: resize (a text box: its letter size)
      const r = 6 / view.s, x = b.r + 4 / view.s, y = b.b + 4 / view.s;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 6.3); ctx.fill(); ctx.stroke();
      // a text box's side: where it wraps
      if (one.kind === "t" && !Array.isArray(b.o.mx)) {
        const hx = b.r + 4 / view.s, hy = (b.t + b.b) / 2, hw = 5 / view.s, hh = 16 / view.s;
        ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(hx - hw / 2, hy - hh / 2, hw, hh, hw / 2); else ctx.rect(hx - hw / 2, hy - hh / 2, hw, hh);
        ctx.fill(); ctx.stroke();
      }
    }
    ctx.restore();
  }
  function frame() {
    if (doc && W && H) smoothStep();
    if (dirty) {
      dirty = false;
      if (doc && W && H) drawPage();
      else { ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.fillStyle = "#1a2433"; ctx.fillRect(0, 0, W, H); }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ======================================================================== selecting, moving, typing
  const sel = new Set();   // {kind: "t"|"i"|"s", id}
  // Hand (the default) moves around; Select picks things the same four ways as the app; Text types
  let tool = "hand", lastTool = "hand";
  const SEL_MODES = [["box", "Box", "Drag a rectangle"], ["lasso", "Lasso", "Draw around it"],
    ["window", "Window", "Drag right: only what's fully inside. Drag left: anything it touches"], ["chain", "Chain", "Click things one after another; click one again to drop it"]];
  let selMode = SEL_MODES.some(m => m[0] === LS.getItem("desk.selMode")) ? LS.getItem("desk.selMode") : "box";
  function setTool(t) {
    if (t !== "text") lastTool = t;
    tool = t;
    $("toolHand").setAttribute("aria-pressed", t === "hand"); $("toolSel").setAttribute("aria-pressed", t === "sel"); $("toolText").setAttribute("aria-pressed", t === "text");
    $("toolPen").setAttribute("aria-pressed", t === "pen"); $("toolErase").setAttribute("aria-pressed", t === "erase"); $("toolLaser").setAttribute("aria-pressed", t === "laser");
    stage.classList.toggle("ink", t === "pen" || t === "erase" || t === "laser");
    $("selMode").hidden = t !== "sel";
    $("selModeT").textContent = SEL_MODES.find(m => m[0] === selMode)[1];
    stage.classList.toggle("text", t === "text"); stage.classList.toggle("hand", t === "hand");
  }
  $("toolHand").onclick = () => setTool("hand");
  $("toolSel").onclick = () => setTool("sel");
  $("toolText").onclick = () => setTool("text");
  $("toolPen").onclick = () => setTool("pen");
  $("toolErase").onclick = () => setTool("erase");
  $("toolLaser").onclick = () => { if (!onPhoneNote()) toast("The laser shows on the big screen while this note is open on your phone."); setTool("laser"); };
  // ---- the pen: color, size, pen or highlighter (kept on this computer)
  const PEN_COLORS = ["#202124", "#1565c0", "#d32f2f", "#2e7d32", "#7b1fa2", "#ef6c00", "#ffffff", "#fdd835"];
  const PEN_SIZES = [[1.5, "Fine"], [2.5, "Medium"], [4, "Bold"], [7, "Thick"]];
  const pen = (() => { const d0 = { color: "#202124", size: 2.5, hl: false }; try { return Object.assign(d0, JSON.parse(LS.getItem("desk.pen") || "{}")); } catch (_) { return d0; } })();
  function penUi() {
    $("penDot").style.background = pen.color; $("penDot").style.opacity = pen.hl ? 0.5 : 1;
    const c = $("penColors"); c.innerHTML = "";
    for (const col of PEN_COLORS) {
      const b = document.createElement("button"); b.style.background = col; b.title = col; b.setAttribute("aria-pressed", String(col === pen.color));
      b.onclick = () => { pen.color = col; savePen(); penUi(); setTool("pen"); };
      c.appendChild(b);
    }
    const z = $("penSizes"); z.innerHTML = "";
    for (const [w, n] of PEN_SIZES) {
      const b = document.createElement("button"); b.className = "btn ghost small"; b.textContent = n; b.setAttribute("aria-pressed", String(w === pen.size));
      b.onclick = () => { pen.size = w; savePen(); penUi(); setTool("pen"); };
      z.appendChild(b);
    }
    $("penHl").checked = pen.hl;
  }
  function savePen() { LS.setItem("desk.pen", JSON.stringify(pen)); }
  $("penHl").onchange = () => { pen.hl = $("penHl").checked; savePen(); penUi(); setTool("pen"); };
  $("penMenu").onclick = e => {
    e.stopPropagation();
    const p = $("penPop");
    if (!p.hidden) { p.hidden = true; return; }
    penUi(); p.hidden = false;
    const r = $("penMenu").getBoundingClientRect();
    p.style.top = (r.bottom + 6) + "px"; p.style.left = Math.max(8, Math.min(r.left - 100, innerWidth - 250)) + "px";
  };
  document.addEventListener("pointerdown", e => { const p = $("penPop"); if (!p.hidden && !p.contains(e.target) && !e.target.closest("#penMenu")) p.hidden = true; });
  penUi();
  let inkNow = null;   // the line being drawn
  // the eraser takes whole lines it touches
  function eraseAt(p, g) {
    // a fast swipe: every bit of the way since the last point, not only where the mouse was seen
    const last = g.last; g.last = p;
    if (last) { const d = Math.hypot(p.x - last.x, p.y - last.y), step = 3 / view.s; if (d > step) { const n = Math.ceil(d / step); for (let i = 1; i < n; i++) eraseOne({ x: last.x + (p.x - last.x) * i / n, y: last.y + (p.y - last.y) * i / n }, g); } }
    eraseOne(p, g);
  }
  function eraseOne(p, g) {
    const r = 6 / view.s;
    for (const s of doc.strokes) {
      if (s.hide || p.x < s.minx - r - s.w || p.x > s.maxx + r + s.w || p.y < s.miny - r - s.w || p.y > s.maxy + r + s.w) continue;
      const lim = r + s.w / 2, n = s.xs.length;
      let touch = false;
      for (let i = 0; i < n && !touch; i++) {
        const ax = s.xs[i], ay = s.ys[i], bx = i + 1 < n ? s.xs[i + 1] : ax, by = i + 1 < n ? s.ys[i + 1] : ay;
        const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / L)) : 0;
        if (Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy)) <= lim) touch = true;
      }
      if (touch) { s.hide = true; g.gone.add(s.id); dirty = true; }
    }
  }
  $("selMode").onclick = e => {
    const b = e.currentTarget.getBoundingClientRect();
    menu(b.left, b.bottom, SEL_MODES.map(m => [(m[0] === selMode ? "✓ " : "    ") + m[1] + " · " + m[2], () => { selMode = m[0]; LS.setItem("desk.selMode", m[0]); setTool("sel"); }]));
  };
  setTool("hand");
  const pointIn = (pts, x, y) => {   // inside a lasso (even-odd)
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i], b = pts[j];
      if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  };
  function addSel(h) { if (!isSel(h)) sel.add(h); }
  function dropOne(h) { for (const k of [...sel]) if (k.kind === h.kind && k.id === h.id) sel.delete(k); }

  function hit(p) {
    const d = doc, pad = 4 / view.s;
    const all = [...[...d.texts.values()].map(o => ({ kind: "t", o })), ...[...d.images.values()].map(o => ({ kind: "i", o }))]
      .sort((a, b) => (b.o.z == null ? b.o.id : b.o.z) - (a.o.z == null ? a.o.id : a.o.z));
    for (const h of all) {
      const o = h.o;
      if (p.x >= o.x - pad && p.x <= o.x + o.w + pad && p.y >= o.y - pad && p.y <= o.y + o.h + pad) return { kind: h.kind, id: o.id };
    }
    // the Start here frame: by its edge or its label (its inside is the page, to type and select on)
    const s = d.start;
    if (s) {
      const e = 8 / view.s, lab = 26 / view.s;
      const inOuter = p.x >= s.x - e && p.x <= s.x + s.w + e && p.y >= s.y - lab && p.y <= s.y + s.h + e;
      const inInner = p.x > s.x + e && p.x < s.x + s.w - e && p.y > s.y + e && p.y < s.y + s.h - e;
      if (inOuter && !inInner) return { kind: "s", id: 0 };
    }
    return null;
  }
  const isSel = h => [...sel].some(k => k.kind === h.kind && k.id === h.id);
  function selOnly(h) { sel.clear(); if (h) sel.add(h); styleBar(); dirty = true; }
  // which handle of a single selected thing is under the pointer: "corner", "side" (a text box's wrap) or null
  function onHandle(px, py) {
    if (sel.size !== 1) return null;
    const k = [...sel][0], b = boxOf(k); if (!b) return null;
    const hx = (b.r + 4 / view.s) * view.s + view.x, hy = (b.b + 4 / view.s) * view.s + view.y;
    if (Math.hypot(px - hx, py - hy) < 10) return "corner";
    if (k.kind === "t" && !Array.isArray(b.o.mx)) {
      const sy = ((b.t + b.b) / 2) * view.s + view.y;
      if (Math.abs(px - hx) < 8 && Math.abs(py - sy) < 14) return "side";
    }
    return null;
  }
  const startRect = s => s ? [s.x, s.y, s.w, s.h] : null;

  let drag = null, spaceDown = false;
  stage.addEventListener("contextmenu", e => e.preventDefault());
  stage.addEventListener("pointerdown", e => {
    if (!doc) return;
    if (editing && e.target === $("edit")) return;
    finishEdit();
    stage.setPointerCapture(e.pointerId);
    const r = stage.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top, p = toWorld(px, py);
    // move around: Space + drag, the middle or right button (or the scroll wheel)
    if (e.button === 1 || e.button === 2 || spaceDown) { stopFollowing(); drag = { kind: "pan", sx: px, sy: py, vx: view.x, vy: view.y }; stage.classList.add("panning"); return; }
    // the big screen's frame (drag its label or corner) and the phone's label (click: go there)
    if (pbox.bs && bsVp && onPhoneNote() && (inBox(bsTag, p) || inBox(bsHandle, p))) {
      drag = { kind: "bs", size: inBox(bsHandle, p) && !inBox(bsTag, p), sx: p.x, sy: p.y, r0: Object.assign({}, bsVp) };
      return;
    }
    if (pboxShown() && inBox(phoneTag, p)) { goToPhone(); return; }
    if (tool === "laser") { drag = { kind: "laser" }; laserAt(p); return; }
    if (tool === "pen" && !doc.ro) {
      stopFollowing();
      inkNow = makeStroke({ id: 0, k: pen.hl ? 1 : 0, c: pen.color, o: 255, w: pen.hl ? pen.size * 4 : pen.size, p: [Math.round(p.x * 10), Math.round(p.y * 10)] });
      drag = { kind: "ink", lx: px, ly: py }; dirty = true;
      return;
    }
    if (tool === "erase" && !doc.ro) { drag = { kind: "erase", gone: new Set() }; eraseAt(p, drag); return; }
    const hd = !doc.ro && onHandle(px, py);
    if (hd) {
      const k = [...sel][0], b = boxOf(k);
      drag = { kind: hd === "side" ? "wrap" : "size", k, o: b.o, x0: b.o.x, y0: b.o.y, w0: b.o.w, h0: b.o.h, s0: b.o.s, bw0: b.o.bw || 0, px, py };
      return;
    }
    const h = hit(p);
    if (tool === "text" && !doc.ro && !(h && h.kind === "t")) { newText(p); setTool(lastTool); return; }
    // Hand: dragging moves around. A click (no drag) on something selects it, and something selected drags along
    if (tool === "hand") {
      if (h && isSel(h) && !doc.ro) { drag = { kind: "move", sx: p.x, sy: p.y, dx: 0, dy: 0 }; return; }
      drag = { kind: "pan", sx: px, sy: py, vx: view.x, vy: view.y, click: h || "none", moved: false };
      stage.classList.add("panning");
      return;
    }
    // Select, Chain: each click adds or drops one thing (a selected one still drags the lot)
    if (selMode === "chain") {
      if (!h) return;
      if (!isSel(h)) { addSel(h); styleBar(); dirty = true; drag = doc.ro ? null : { kind: "move", sx: p.x, sy: p.y, dx: 0, dy: 0 }; }
      else drag = { kind: "move", sx: p.x, sy: p.y, dx: 0, dy: 0, chainDrop: h };
      return;
    }
    if (h) {
      if (e.shiftKey) { isSel(h) ? dropOne(h) : sel.add(h); styleBar(); dirty = true; return; }
      if (!isSel(h)) selOnly(h);
      drag = doc.ro ? null : { kind: "move", sx: p.x, sy: p.y, dx: 0, dy: 0 };
      return;
    }
    // empty page: Box, Window or Lasso around what to select
    if (!e.shiftKey) selOnly(null);
    if (selMode === "lasso") drag = { kind: "lasso", pts: [p] };
    else drag = { kind: "box", sx: p.x, sy: p.y, ex: p.x, ey: p.y, win: selMode === "window" };
  });
  stage.addEventListener("pointermove", e => {
    if (!drag) return;
    const r = stage.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
    if (drag.kind === "pan") {
      if (Math.abs(px - drag.sx) + Math.abs(py - drag.sy) > 4) drag.moved = true;
      setView({ s: view.s, x: drag.vx + px - drag.sx, y: drag.vy + py - drag.sy }); return;
    }
    const p = toWorld(px, py);
    if (drag.kind === "ink") {
      if (Math.hypot(px - drag.lx, py - drag.ly) < 1.5) return;
      drag.lx = px; drag.ly = py;
      for (const ev of (e.getCoalescedEvents ? e.getCoalescedEvents() : [e])) { const q = toWorld(ev.clientX - r.left, ev.clientY - r.top); addPts(inkNow, [Math.round(q.x * 10), Math.round(q.y * 10)]); }
      dirty = true; return;
    }
    if (drag.kind === "erase") { eraseAt(p, drag); return; }
    if (drag.kind === "laser") { laserAt(p); return; }
    if (drag.kind === "bs") {
      const r0 = drag.r0, dx = p.x - drag.sx, dy = p.y - drag.sy;
      if (drag.size) { const w = Math.max(r0.w * 0.1, r0.w + dx); bsVp = { x: r0.x, y: r0.y, w, h: w * r0.h / r0.w }; }   // keeps the big screen's shape
      else bsVp = { x: r0.x + dx, y: r0.y + dy, w: r0.w, h: r0.h };
      sendBigScreen([bsVp.x, bsVp.y, bsVp.w, bsVp.h], false);
      dirty = true; return;
    }
    if (drag.kind === "box") { drag.ex = p.x; drag.ey = p.y; dirty = true; }
    else if (drag.kind === "lasso") { const q = drag.pts[drag.pts.length - 1]; if (Math.hypot(p.x - q.x, p.y - q.y) * view.s > 3) { drag.pts.push(p); dirty = true; } }
    else if (drag.kind === "move") {
      const dx = p.x - drag.sx - drag.dx, dy = p.y - drag.sy - drag.dy;
      for (const k of sel) { const b = boxOf(k); if (b) { b.o.x += dx; b.o.y += dy; } }
      drag.dx += dx; drag.dy += dy; dirty = true;
    } else if (drag.kind === "size") {
      const o = drag.o, f = Math.max(0.1, (drag.w0 + (px - drag.px) / view.s) / drag.w0);
      if (drag.k.kind === "t") { o.s = clamp(Math.round(drag.s0 * f * 2) / 2, 6, 300); o.ln = null; o.phoneSize = false; layoutText(o); }
      else { o.w = drag.w0 * f; o.h = drag.h0 * f; }   // pictures and the Start here frame keep their shape
      dirty = true;
    } else if (drag.kind === "wrap") {
      const o = drag.o;
      o.bw = Math.max(o.s * 2, drag.w0 + (px - drag.px) / view.s);
      o.ln = null; o.phoneSize = false; layoutText(o); dirty = true;
    }
  });
  const endDrag = () => {
    stage.classList.remove("panning");
    const g = drag; drag = null;
    if (!g || !doc) return;
    if (g.kind === "ink") {
      const s = inkNow; inkNow = null;
      if (s && s.xs.length) change([{ k: "st", s: strokeData(s) }]);
      dirty = true; return;
    }
    if (g.kind === "erase") {
      for (const s of doc.strokes) s.hide = false;
      if (g.gone.size) change([{ k: "rm", x: [], i: [], s: [...g.gone] }]);
      dirty = true; return;
    }
    if (g.kind === "laser") { laserUp(); return; }
    if (g.kind === "bs") { if (bsVp) sendBigScreen([bsVp.x, bsVp.y, bsVp.w, bsVp.h], true); dirty = true; return; }
    if (g.kind === "pan") {
      // a click with the hand: select what's under it (or let go of everything)
      if (!g.moved) { selOnly(g.click === "none" ? null : g.click); }
      else if (!$("hint").hidden) { $("hint").hidden = true; LS.setItem("desk.seenMoveHint", "1"); }   // they've found it
    } else if (g.kind === "box") {
      const l = Math.min(g.sx, g.ex), t = Math.min(g.sy, g.ey), rr = Math.max(g.sx, g.ex), bb = Math.max(g.sy, g.ey);
      if (rr - l > 2 / view.s || bb - t > 2 / view.s) {
        // Window dragged right: only what's fully inside; otherwise anything the box touches
        const inside = g.win && g.ex >= g.sx;
        const ok = o => inside ? (o.x >= l && o.x + o.w <= rr && o.y >= t && o.y + o.h <= bb) : (o.x < rr && o.x + o.w > l && o.y < bb && o.y + o.h > t);
        doc.texts.forEach(o => { if (ok(o)) addSel({ kind: "t", id: o.id }); });
        doc.images.forEach(o => { if (ok(o)) addSel({ kind: "i", id: o.id }); });
      }
      styleBar();
    } else if (g.kind === "lasso") {
      if (g.pts.length > 2) {
        const mid = o => pointIn(g.pts, o.x + o.w / 2, o.y + o.h / 2);
        doc.texts.forEach(o => { if (mid(o)) addSel({ kind: "t", id: o.id }); });
        doc.images.forEach(o => { if (mid(o)) addSel({ kind: "i", id: o.id }); });
      }
      styleBar();
    } else if (g.kind === "move" && g.chainDrop && Math.abs(g.dx) < 0.01 && Math.abs(g.dy) < 0.01) {
      dropOne(g.chainDrop); styleBar();   // Chain: clicked again without moving it: drop it
    } else if (g.kind === "move" && (Math.abs(g.dx) > 0.01 || Math.abs(g.dy) > 0.01)) {
      // put back, then do it as a change (so Undo and the phone get it)
      for (const k of sel) { const b = boxOf(k); if (b) { b.o.x -= g.dx; b.o.y -= g.dy; } }
      const x = [...sel].filter(k => k.kind === "t").map(k => k.id), i = [...sel].filter(k => k.kind === "i").map(k => k.id);
      const steps = [];
      if (x.length || i.length) steps.push({ k: "mv", x, i, dx: g.dx, dy: g.dy });
      if (isSel({ kind: "s", id: 0 }) && doc.start) { const s = doc.start; steps.push({ k: "start", r: [s.x + g.dx, s.y + g.dy, s.w, s.h] }); }
      change(steps);
    } else if (g.kind === "size") {
      const o = g.o;
      if (g.k.kind === "t") { const s = o.s; o.s = g.s0; layoutText(o); if (s !== g.s0) change([{ k: "tx", id: o.id, s: { s } }]); }
      else {
        const w = o.w, h = o.h; o.w = g.w0; o.h = g.h0;
        if (Math.abs(w - g.w0) > 0.01) change([g.k.kind === "s" ? { k: "start", r: [o.x, o.y, w, h] } : { k: "ii", id: o.id, x: o.x, y: o.y, w, h }]);
      }
      styleBar();
    } else if (g.kind === "wrap") {
      const o = g.o, bw = Math.round(o.bw);
      o.bw = g.bw0; o.ln = null; layoutText(o);
      if (bw !== g.bw0) change([{ k: "tx", id: o.id, s: { bw } }]);
    }
    dirty = true;
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
  stage.addEventListener("dblclick", e => {
    if (!doc || doc.ro) return;
    const r = stage.getBoundingClientRect(), p = toWorld(e.clientX - r.left, e.clientY - r.top);
    const h = hit(p);
    if (h && h.kind === "t") editText(doc.texts.get(h.id));
    else if (!h) newText(p);
  });
  stage.addEventListener("wheel", e => {
    if (!doc) return;
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    stopFollowing();
    if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * 0.0025), e.clientX - r.left, e.clientY - r.top);
    else setView({ s: view.s, x: view.x - (e.shiftKey ? e.deltaY : e.deltaX), y: view.y - (e.shiftKey ? 0 : e.deltaY) });
  }, { passive: false });
  $("zoomIn").onclick = () => zoomAt(1.25, W / 2, H / 2);
  $("zoomOut").onclick = () => zoomAt(0.8, W / 2, H / 2);
  $("zoomFit").onclick = fitWidth;
  $("fitAll").onclick = fitAll;

  // ---- typing: a text box editor over the page
  const ed = $("edit");
  let editing = null;   // { t, isNew }
  let lastStyle = (() => { try { return JSON.parse(LS.getItem("desk.style") || "null") || {}; } catch (_) { return {}; } })();
  function newText(p) {
    if (!doc || doc.ro) return;
    const st = Object.assign({ s: 22, c: "#202124", o: 255, b: false, i: false, u: false, k: false, fn: 0, al: 0, pv: false }, lastStyle, { pv: false });
    const t = layoutText(Object.assign({ id: null, t: "", x: p.x, y: p.y - st.s * 0.6, z: 1e18, bw: 0 }, st));
    editText(t, true);
  }
  function editText(t, isNew) {
    if (!t || (doc && doc.ro)) return;
    if (Array.isArray(t.mx)) { toast("Equations are changed on the phone (Convert to math)."); return; }
    editing = { t, isNew: !!isNew, before: textState(t) };
    if (!isNew) selOnly({ kind: "t", id: t.id });
    ed.hidden = false; ed.value = t.t;
    ed.classList.toggle("wrap", t.bw > 0);
    placeEdit(); dirty = true;
    ed.focus(); if (!isNew) ed.select();
    styleBar();
  }
  function placeEdit() {
    if (!editing) return;
    const t = editing.t, s = view.s;
    ed.style.font = fontFor(Object.assign({}, t, { s: t.s * s }));
    ed.style.color = t.c; ed.style.textAlign = ["left", "center", "right"][t.al | 0];
    ed.style.textDecoration = (t.u ? "underline " : "") + (t.k ? "line-through" : "");
    ed.style.left = (t.x * s + view.x - 3) + "px"; ed.style.top = (t.y * s + view.y - 2) + "px";
    ed.style.background = t.pv ? "rgba(255,236,179,.9)" : "rgba(255,255,255,.75)";
    // grows with what's typed
    mctx.font = fontFor(t);
    const lines = ed.value.split("\n");
    const w = t.bw > 0 ? t.bw * s : Math.max(40, ...lines.map(l => mctx.measureText(l + "  ").width * s));
    ed.style.width = (w + 8) + "px";
    ed.style.height = "auto"; ed.style.height = Math.max(t.s * 1.17 * s, ed.scrollHeight) + 4 + "px";
  }
  ed.addEventListener("input", placeEdit);
  ed.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); finishEdit(); }
    else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishEdit(); }
    e.stopPropagation();
  });
  ed.addEventListener("blur", () => setTimeout(() => { if (editing && document.activeElement !== ed && !$("style").contains(document.activeElement)) finishEdit(); }, 120));
  function finishEdit() {
    if (!editing) return;
    const { t, isNew, before } = editing;
    editing = null; ed.hidden = true; dirty = true;
    const text = ed.value.replace(/\s+$/, "");
    if (isNew) {
      if (!text.trim()) { styleBar(); return; }
      const s = textState(Object.assign({}, t, { t: text }));
      change([{ k: "tx", id: 0, s }]);
      const nt = [...doc.texts.values()].pop();
      if (nt) selOnly({ kind: "t", id: nt.id });
    } else if (!text.trim()) change([{ k: "rm", x: [t.id], i: [] }]);
    else {
      const now = textState(t); now.t = text;
      const diff = {}; let any = false;
      for (const k in now) if (now[k] !== before[k]) { diff[k] = now[k]; any = true; }
      if (any) { Object.assign(t, before); layoutText(t); change([{ k: "tx", id: t.id, s: diff }]); }
    }
    styleBar();
  }

  // ---- the text style bar (for selected text boxes, or the one being typed)
  const SIZES = [10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48, 56, 64, 72, 96];
  const COLORS = ["#202124", "#1a73e8", "#d93025", "#188038", "#e37400", "#9334e6", "#ffffff"];
  SIZES.forEach(v => { const o = document.createElement("option"); o.value = v; o.textContent = v; $("fsize").appendChild(o); });
  FONT_NAMES.forEach((n, i) => { const o = document.createElement("option"); o.value = i; o.textContent = n; $("ffont").appendChild(o); });
  COLORS.forEach(c => { const b = document.createElement("button"); b.className = "swatch"; b.style.background = c; b.dataset.c = c; b.title = c; b.setAttribute("aria-label", "Color " + c); $("swatches").appendChild(b); });
  function selTexts() { if (editing) return [editing.t]; return doc ? [...sel].filter(k => k.kind === "t").map(k => doc.texts.get(k.id)).filter(Boolean) : []; }
  function styleBar() {
    const ts = selTexts(), any = sel.size > 0 || !!editing;
    $("style").hidden = !doc || !any || doc.ro;
    if ($("style").hidden) return;
    const t = ts[0];
    // pictures only: just Delete
    $("style").querySelectorAll(":scope > :not(#delSel)").forEach(e => { e.style.display = t ? "" : "none"; });
    if (!t) return;
    $("swatches").querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", b.dataset.c === t.c));
    const sz = Math.round(t.s);
    if (![...$("fsize").options].some(o => +o.value === sz)) { const o = document.createElement("option"); o.value = sz; o.textContent = sz; $("fsize").appendChild(o); }
    $("fsize").value = sz;
    $("ffont").value = (t.fn | 0) < 6 ? t.fn | 0 : 0;
    $("fb").setAttribute("aria-pressed", !!t.b); $("fi").setAttribute("aria-pressed", !!t.i); $("fu").setAttribute("aria-pressed", !!t.u);
    $("priv").setAttribute("aria-pressed", !!t.pv);
    $("fcolor").value = /^#[0-9a-f]{6}$/i.test(t.c) ? t.c : "#202124";
  }
  function restyle(s) {
    Object.assign(lastStyle, s); delete lastStyle.pv; LS.setItem("desk.style", JSON.stringify(lastStyle));
    if (editing) {
      const t = editing.t; Object.assign(t, s); t.ln = null; t.phoneSize = false; layoutText(t); placeEdit(); styleBar(); ed.focus();
      return;
    }
    const ts = selTexts();
    if (ts.length) change(ts.map(t => ({ k: "tx", id: t.id, s })));
    styleBar();
  }
  $("fsize").onchange = () => restyle({ s: +$("fsize").value });
  $("ffont").onchange = () => restyle({ fn: +$("ffont").value });
  $("fb").onclick = () => restyle({ b: $("fb").getAttribute("aria-pressed") !== "true" });
  $("fi").onclick = () => restyle({ i: $("fi").getAttribute("aria-pressed") !== "true" });
  $("fu").onclick = () => restyle({ u: $("fu").getAttribute("aria-pressed") !== "true" });
  $("swatches").onclick = e => { const b = e.target.closest("button"); if (b) restyle({ c: b.dataset.c }); };
  $("fcolor").onchange = () => restyle({ c: $("fcolor").value });
  $("priv").onclick = () => {
    const on = $("priv").getAttribute("aria-pressed") !== "true";
    restyle({ pv: on });
    if (on) toast("Private: shows on your phone and here, never on the big screen.");
  };
  $("style").addEventListener("pointerdown", e => { e.stopPropagation(); if (editing && e.target.tagName !== "SELECT" && e.target.tagName !== "INPUT") e.preventDefault(); });   // keep typing
  function deleteSel() {
    if (!doc || doc.ro || !sel.size) return;
    const x = [...sel].filter(k => k.kind === "t").map(k => k.id), i = [...sel].filter(k => k.kind === "i").map(k => k.id);
    const st = isSel({ kind: "s", id: 0 });
    sel.clear();
    const steps = [];
    if (x.length || i.length) steps.push({ k: "rm", x, i });
    if (st) steps.push({ k: "start", r: null });
    change(steps);
    styleBar();
  }
  $("delSel").onclick = () => { if (editing) { ed.value = ""; finishEdit(); } else deleteSel(); };

  // ---- Find in note (Ctrl+F): typed text; Enter / Shift+Enter step through, Esc closes
  function openFind() {
    const b = $("findBar"); b.hidden = false;
    $("findIn").focus(); $("findIn").select();
    findRun(); dirty = true;
  }
  function closeFind() { $("findBar").hidden = true; find = { q: "", hits: [], at: -1 }; dirty = true; }
  function findRun() {
    const q = $("findIn").value.trim().toLowerCase();
    find.q = q; find.hits = []; find.at = -1;
    if (q && doc) {
      const list = [...doc.texts.values()].filter(t => (t.t || "").toLowerCase().includes(q));
      list.sort((a, b) => Math.abs(a.y - b.y) > 8 ? a.y - b.y : a.x - b.x);
      find.hits = list.map(t => t.id);
    }
    if (find.hits.length) findGo(0);
    findCount(); dirty = true;
  }
  function findCount() {
    $("findN").textContent = !find.q ? "" : find.hits.length ? (find.at + 1) + " / " + find.hits.length : "No matches";
    $("findN").classList.toggle("none", !!find.q && !find.hits.length);
  }
  function findGo(i) {
    if (!find.hits.length) return;
    find.at = (i + find.hits.length) % find.hits.length;
    const t = doc.texts.get(find.hits[find.at]); if (!t) return;
    // in view at this zoom (zoomed out too far to read: a readable zoom)
    const s = view.s < 0.6 ? 1 : view.s;
    setView({ s, x: W / 2 - (t.x + t.w / 2) * s, y: H / 2 - (t.y + t.h / 2) * s });
    findCount(); dirty = true;
  }
  $("findIn").addEventListener("input", findRun);
  $("findIn").addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); findGo(find.at + (e.shiftKey ? -1 : 1)); }
    else if (e.key === "Escape") { e.preventDefault(); closeFind(); stage.focus(); }
  });
  $("findPrev").onclick = () => findGo(find.at - 1);
  $("findNext").onclick = () => findGo(find.at + 1);
  $("findX").onclick = closeFind;

  // ---- keys
  addEventListener("keydown", e => {
    if (e.key === " " && e.target === document.body) { spaceDown = true; stage.classList.add("pan"); e.preventDefault(); return; }
    const inField = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && doc && !editing) { e.preventDefault(); openFind(); return; }
    if (e.key === "?" && !inField && !editing && !document.querySelector("dialog[open]")) { e.preventDefault(); $("keys").showModal(); return; }
    if (!doc || editing || $("dlg").open) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); undoRedo(!e.shiftKey); }
    else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); undoRedo(false); }
    else if (mod && (e.key === "=" || e.key === "+")) { e.preventDefault(); zoomAt(1.25, W / 2, H / 2); }
    else if (mod && e.key === "-") { e.preventDefault(); zoomAt(0.8, W / 2, H / 2); }
    else if (mod && e.key === "0") { e.preventDefault(); fitAll(); }
    else if (mod && e.key.toLowerCase() === "a") { e.preventDefault(); sel.clear(); doc.texts.forEach(t => sel.add({ kind: "t", id: t.id })); doc.images.forEach(m => sel.add({ kind: "i", id: m.id })); styleBar(); dirty = true; }
    else if (mod && ["b", "i", "u"].includes(e.key.toLowerCase()) && selTexts().length) { e.preventDefault(); $("f" + e.key.toLowerCase()).click(); }
    else if (mod && e.key.toLowerCase() === "d") { e.preventDefault(); if (!doc.ro) duplicateSel(); }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSel(); }
    else if (e.key === "Escape") { selOnly(null); if (tool === "text") setTool(lastTool); }
    else if (e.key === "Enter") { const t = selTexts()[0]; if (t) { e.preventDefault(); editText(t); } }
    else if (!mod && e.key.toLowerCase() === "t") setTool("text");
    else if (!mod && e.key.toLowerCase() === "v") setTool("sel");
    else if (!mod && e.key.toLowerCase() === "h") setTool("hand");
    else if (!mod && e.key.toLowerCase() === "p") setTool("pen");
    else if (!mod && e.key.toLowerCase() === "e") setTool("erase");
    else if (!mod && e.key.toLowerCase() === "l") $("toolLaser").click();
    else if (e.key.startsWith("Arrow") && sel.size && !doc.ro) {
      e.preventDefault();
      const st = e.shiftKey ? 10 : 1, dx = e.key === "ArrowLeft" ? -st : e.key === "ArrowRight" ? st : 0, dy = e.key === "ArrowUp" ? -st : e.key === "ArrowDown" ? st : 0;
      change([{ k: "mv", x: [...sel].filter(k => k.kind === "t").map(k => k.id), i: [...sel].filter(k => k.kind === "i").map(k => k.id), dx, dy }]);
    }
  });
  addEventListener("keyup", e => { if (e.key === " ") { spaceDown = false; stage.classList.remove("pan"); } });

  // ======================================================================== pictures and PDFs
  const uploads = new Map();
  const PIECE = 560 * 1024;   // bytes per piece: well under the relay's 1 MB per message once it's text
  const b64 = bytes => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
  // sends a JPG/PNG to the phone in pieces; resolves to { f, w, h }
  async function upload(blob) {
    if (!phone || !phone.ok) throw new Error("Your phone isn't connected.");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const u = uid().slice(0, 16), n = Math.max(1, Math.ceil(bytes.length / PIECE));
    if (n > 60) throw new Error("That picture is too big.");
    const done = new Promise((resolve, reject) => {
      const t = setTimeout(() => { uploads.delete(u); reject(new Error("Your phone didn't answer.")); }, 120000);
      uploads.set(u, { resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); } });
    });
    for (let i = 0; i < n; i++) if (!send({ t: "dk", op: "up", u, i, n, b: b64(bytes.subarray(i * PIECE, (i + 1) * PIECE)) })) { uploads.delete(u); throw new Error("Your phone isn't connected."); }
    return done;
  }
  // a picture as InkBeam keeps them: JPG (PNG if it has see-through parts), at most 3072 px on its long side
  async function prepare(file) {
    const bmp = await createImageBitmap(file);
    const long = Math.max(bmp.width, bmp.height), k = Math.min(1, 3072 / long);
    const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const png = file.type === "image/png" || file.type === "image/gif" || file.type === "image/webp";
    if (k === 1 && (file.type === "image/jpeg" || (file.type === "image/png" && file.size < 6e6))) return { blob: file, w, h };
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const x = c.getContext("2d");
    let alpha = false;
    x.drawImage(bmp, 0, 0, w, h);
    if (png) { const px = x.getImageData(0, 0, Math.min(w, 256), Math.min(h, 256)).data; for (let i = 3; i < px.length; i += 16) if (px[i] < 250) { alpha = true; break; } }
    if (!alpha) { x.globalCompositeOperation = "destination-over"; x.fillStyle = "#fff"; x.fillRect(0, 0, w, h); }
    const blob = await new Promise(r => c.toBlob(r, alpha ? "image/png" : "image/jpeg", 0.9));
    return { blob, w, h };
  }
  let pdfjs = null;
  function loadPdfJs() {
    if (pdfjs) return pdfjs;
    pdfjs = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
      s.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js"; resolve(window.pdfjsLib); };
      s.onerror = () => { pdfjs = null; reject(new Error("Couldn't load the PDF reader. Check the internet connection.")); };
      document.head.appendChild(s);
    });
    return pdfjs;
  }
  // every page as a JPG, sharp enough to zoom in on (about 1700 px wide), with its size in points
  async function* pdfPages(file) {
    const lib = await loadPdfJs();
    const pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const n = Math.min(pdf.numPages, 200);
    for (let i = 1; i <= n; i++) {
      busy("Reading the PDF… page " + i + " of " + n);
      const page = await pdf.getPage(i);
      const vp1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: clamp(1700 / vp1.width, 1, 4) });
      const c = document.createElement("canvas"); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: x, viewport: vp }).promise;
      const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.9));
      yield { blob, pw: vp1.width, ph: vp1.height, w: c.width, h: c.height, i, n };
      page.cleanup();
    }
  }
  // files dropped, pasted or picked: pictures and PDF pages, one under the other from [at] (page units)
  async function addFiles(files, at) {
    if (!doc || doc.ro) { toast(doc ? "Connect your phone to change this note." : "Open a note first.", true); return; }
    const d = doc;
    files = [...files].filter(f => /^image\//.test(f.type) || f.type === "application/pdf" || /\.pdf$/i.test(f.name));
    if (!files.length) { toast("Only pictures and PDFs can go on a note.", true); return; }
    // where they go: where they were dropped, else the middle of what's showing (the middle of the page, with pages)
    const midX = d.bg.pm ? d.bg.pw / 2 : (W / 2 - view.x) / view.s;
    let y = at ? at.y : Math.max(d.bg.pm ? 20 : -1e9, (H / 4 - view.y) / view.s);
    const steps = [];
    try {
      for (const f of files) {
        const pdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name);
        const items = [];
        if (pdf) {
          const set = Date.now();
          for await (const pg of pdfPages(f)) items.push({ blob: pg.blob, w: pg.pw, h: pg.ph, nw: pg.w, nh: pg.h, ps: set, pn: pg.i });
        } else {
          busy("Adding the picture…");
          const p = await prepare(f);
          const width = Math.min(p.w, d.bg.pm ? d.bg.pw : 600);
          items.push({ blob: p.blob, w: width, h: width * p.h / p.w, nw: p.w, nh: p.h });
        }
        for (const it of items) {
          const x = at ? at.x : midX - it.w / 2;
          const step = { k: "img", x, y, w: it.w, h: it.h, ps: it.ps || 0, pn: it.pn || 0, nw: it.nw, nh: it.nh };
          if (d.kind === "draft") { step.key = "b" + uid(); await idb.put("blobs", it.blob, step.key); }
          else { busy(items.length > 1 ? "Sending page " + it.pn + " of " + items.length + " to your phone…" : "Sending it to your phone…"); step.f = (await upload(it.blob)).f; }
          picCache.set(step.key || step.f, Promise.resolve(URL.createObjectURL(it.blob)));
          steps.push(step);
          y += it.h + 12;
        }
      }
    } catch (e) { toast((e && e.message) || "Couldn't add that.", true); }
    busy();
    if (doc !== d || !steps.length) return;
    // pages: more sheets if the new things run past the last one
    if (d.bg.pm) { const need = Math.ceil((y + 28) / (d.bg.ph + 28)); if (need > d.bg.pc && d.kind === "draft") { d.bg.pc = need; } }
    change(steps);
    sel.clear(); for (const id of [...d.images.keys()].slice(-steps.length)) sel.add({ kind: "i", id }); styleBar();
  }
  $("addPic").onclick = () => $("picIn").click();
  $("picIn").onchange = () => { const f = $("picIn").files; if (f && f.length) addFiles(f); $("picIn").value = ""; };
  let dragDepth = 0;
  stage.addEventListener("dragenter", e => { if (doc && !doc.ro && [...(e.dataTransfer.types || [])].includes("Files")) { dragDepth++; $("drop").hidden = false; e.preventDefault(); } });
  stage.addEventListener("dragover", e => { if (doc && !doc.ro) e.preventDefault(); });
  stage.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("drop").hidden = true; } });
  stage.addEventListener("drop", e => {
    e.preventDefault(); dragDepth = 0; $("drop").hidden = true;
    const r = stage.getBoundingClientRect();
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files, toWorld(e.clientX - r.left, e.clientY - r.top));
  });
  // paste: pictures, or text as a new text box
  addEventListener("paste", e => {
    if (!doc || doc.ro || editing || /^(INPUT|TEXTAREA)$/.test((e.target || {}).tagName)) return;
    const files = [...(e.clipboardData.files || [])];
    // what was copied here (text boxes and pictures, as they were), unless something else was copied since
    if (clip && !files.length && (e.clipboardData.getData("text/plain") || " ") === (clip.text || " ")) { e.preventDefault(); pasteN++; pasteClip(clip, 20 * pasteN); return; }
    if (files.length) { e.preventDefault(); addFiles(files); return; }
    const text = e.clipboardData.getData("text/plain");
    if (text && text.trim()) {
      e.preventDefault();
      const p = toWorld(W / 2 - 150, H / 3);
      const st = Object.assign({ s: 22, c: "#202124", o: 255, b: false, i: false, u: false, k: false, fn: 0, al: 0 }, lastStyle, { pv: false });
      const lines = text.replace(/\r/g, "").split("\n");
      mctx.font = fontFor(st);
      const wide = Math.max(...lines.map(l => mctx.measureText(l).width));
      change([{ k: "tx", id: 0, s: Object.assign(st, { t: text.replace(/\r/g, "").slice(0, 20000), x: p.x, y: p.y, bw: wide > 700 ? 700 : 0 }) }]);
    }
  });

  // ======================================================================== lessons on this computer (drafts)
  const idb = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open("inkbeam-desk", 1);
      r.onupgradeneeded = () => { r.result.createObjectStore("drafts", { keyPath: "id" }); r.result.createObjectStore("blobs"); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    }));
    const run = (store, mode, fn) => open().then(db => new Promise((res, rej) => {
      const tx = db.transaction(store, mode), st = tx.objectStore(store), q = fn(st);
      tx.oncomplete = () => res(q && q.result); tx.onerror = () => rej(tx.error);
    }));
    return {
      get: (s, k) => run(s, "readonly", st => st.get(k)),
      all: s => run(s, "readonly", st => st.getAll()),
      put: (s, v, k) => run(s, "readwrite", st => k === undefined ? st.put(v) : st.put(v, k)),
      del: (s, k) => run(s, "readwrite", st => st.delete(k)),
    };
  })();
  let drafts = [];
  async function loadDrafts() { try { drafts = (await idb.all("drafts")) || []; } catch (_) { drafts = []; } drafts.sort((a, b) => b.modified - a.modified); renderDrafts(); draftBanner(); }
  function renderDrafts() {
    const box = $("draftList"); box.innerHTML = "";
    if (!drafts.length) { box.innerHTML = '<div class="empty">Nothing here yet. Make one with New Note.</div>'; return; }
    for (const dr of drafts) {
      const r = document.createElement("div");
      r.className = "row" + (doc && doc.kind === "draft" && doc.id === dr.id ? " sel" : ""); r.tabIndex = 0;
      r.innerHTML = '<span class="sw" style="background:#ffc107"></span><span class="nm">' + esc(dr.name) + '</span><span class="sub">' + esc(when(dr.modified)) + '</span><button class="more" aria-label="More for ' + esc(dr.name) + '">⋯</button>';
      r.onclick = e => { if (!e.target.closest(".more")) openDraft(dr.id); };
      r.onkeydown = e => { if (e.key === "Enter") r.click(); };
      r.querySelector(".more").onclick = e => { e.stopPropagation(); const b = e.target.getBoundingClientRect(); draftMenu(dr, b.left, b.bottom); };
      box.appendChild(r);
    }
  }
  function draftMenu(dr, x, y, extra) {
    menu(x, y, (extra || []).concat([
      ["Open", () => openDraft(dr.id)],
      ["Send to phone", () => sendDrafts([dr.id])],
      ["Rename…", async () => { const v = await ask("Rename lesson", [{ k: "n", label: "Name", value: dr.name }], "Rename"); if (v && v.n.trim()) { dr.name = v.n.trim(); dr.modified = Date.now(); await idb.put("drafts", dr); if (doc && doc.id === dr.id) { doc.name = dr.name; $("title").textContent = dr.name; } loadDrafts(); } }],
      ["Duplicate", async () => { const c = JSON.parse(JSON.stringify(dr)); c.id = "d" + uid(); c.name = dr.name + " copy"; c.modified = Date.now(); await idb.put("drafts", c); loadDrafts(); }],
      ["Save as file", () => saveFile(dr)],
      "-",
      ["Delete", async () => { if (await confirmIt("Delete \"" + dr.name + "\"?", "It's only on this computer, so it can't be brought back (unless you saved it as a file).", "Delete")) { if (doc && doc.id === dr.id) closeDoc(); await removeDraft(dr); } }, "danger"],
    ]));
  }
  async function removeDraft(dr) {
    for (const m of dr.images || []) if (m.key) try { await idb.del("blobs", m.key); } catch (_) {}
    await idb.del("drafts", dr.id); await loadDrafts();
  }
  $("newDraft").onclick = async () => {
    const v = await ask("New lesson", [{ k: "n", label: "Name", value: "" }, { k: "pg", label: "Paper", type: "seg", options: [["pages", "Pages"], ["endless", "Endless"]], value: "pages" }], "Make it",
      "It's kept on this computer until you send it to your phone.");
    if (!v) return;
    const dr = { id: "d" + uid(), name: v.n.trim() || "Lesson", created: Date.now(), modified: Date.now(), nextId: 1,
      bg: Object.assign({}, BG0, v.pg === "pages" ? { pm: 1, pc: 1 } : { pm: 0 }), texts: [], images: [] };
    await idb.put("drafts", dr);
    await loadDrafts();
    openDraft(dr.id);
  };
  async function openDraft(id) {
    finishEdit();
    if (doc && doc.kind === "phone") send({ t: "dk", op: "close" });
    const dr = await idb.get("drafts", id);
    if (!dr) return;
    const d = blankDoc("draft", dr.id, dr.name);
    d.bg = Object.assign({}, BG0, dr.bg); d.nextId = dr.nextId || 1;
    d.start = Array.isArray(dr.start) ? { x: dr.start[0], y: dr.start[1], w: dr.start[2], h: dr.start[3] } : null;
    d.asp = (phone && phone.asp) || +LS.getItem("desk.asp") || 16 / 9;
    for (const t of dr.texts || []) d.texts.set(t.id, layoutText(Object.assign({}, t)));
    for (const m of dr.images || []) setImage(d, Object.assign({}, m));
    for (const o of dr.strokes || []) { const s = makeStroke(o); finish(s); insertStroke(d, s); }
    setDoc(d, dr.view || null);
    tab("drafts");
  }
  const draftTimers = new Map();
  function saveDraftSoon(d) {
    clearTimeout(draftTimers.get(d.id));
    draftTimers.set(d.id, setTimeout(() => saveDraft(d), 400));
  }
  async function saveDraft(d) {
    draftTimers.delete(d.id);
    // pages: enough sheets for what's on them
    if (d.bg.pm) { let b = 0; d.texts.forEach(t => { b = Math.max(b, t.y + t.h); }); d.images.forEach(m => { b = Math.max(b, m.y + m.h); }); d.strokes.forEach(s => { b = Math.max(b, s.maxy); }); d.bg.pc = Math.max(1, Math.ceil((b + 1) / (d.bg.ph + 28))); }
    const dr = (await idb.get("drafts", d.id)) || { id: d.id, created: Date.now() };
    const keep = ["id", "t", "x", "y", "s", "c", "o", "b", "i", "u", "k", "fn", "al", "bw", "pv", "z"];
    dr.name = d.name; dr.modified = Date.now(); dr.nextId = d.nextId; dr.bg = d.bg; dr.view = d.view; dr.start = startRect(d.start);
    dr.texts = [...d.texts.values()].map(t => { const o = {}; keep.forEach(k => { if (t[k] !== undefined) o[k] = t[k]; }); return o; });
    dr.images = [...d.images.values()].map(m => ({ id: m.id, key: m.key, x: m.x, y: m.y, w: m.w, h: m.h, z: m.z, ps: m.ps || 0, pn: m.pn || 0, nw: m.nw, nh: m.nh }));
    dr.strokes = d.strokes.map(s => Object.assign({ id: s.id }, strokeData(s)));
    // pictures no longer on the lesson (and not waiting in its Undo) are dropped from storage now and then
    await idb.put("drafts", dr);
    const i = drafts.findIndex(x => x.id === dr.id); if (i >= 0) drafts[i] = dr; else drafts.unshift(dr);
    if (!$("paneDrafts").hidden) renderDrafts();
  }

  // a lesson as a saved InkBeam note (Storage.serializeNote): images named by [names] (key → file name)
  function noteJson(dr, names) {
    const argb = (c, o) => ((((o == null ? 255 : o) & 255) << 24) | parseInt(String(c || "#202124").slice(1), 16)) | 0;
    const texts = (dr.texts || []).map(t => {
      const o = { id: t.id, t: t.t, x: t.x, y: t.y, s: t.s, c: argb(t.c, t.o) };
      if (t.b) o.b = true; if (t.i) o.i = true; if (t.u) o.u = true; if (t.k) o.k = true;
      if (t.fn) o.fn = t.fn; if (t.al) o.al = t.al; if (t.bw > 0) o.bw = t.bw; if (t.pv) o.pv = true;
      if (t.z != null && t.z !== t.id) o.z = t.z;
      return o;
    });
    const images = (dr.images || []).filter(m => names[m.key]).map(m => {
      const o = { id: m.id, f: names[m.key], x: m.x, y: m.y, w: m.w, h: m.h, lk: !!m.ps };
      if (m.z != null && m.z !== m.id) o.z = m.z;
      if (m.ps) { o.ps = m.ps; o.pn = m.pn; }
      return o;
    });
    const b = dr.bg || BG0;
    const bg = { type: b.type, sp: b.sp, op: b.op, c: argb(b.c, 255), pm: !!b.pm, pw: b.pw, ph: b.ph, pc: b.pc || 1, pp: argb(b.paper || "#ffffff", 255) };
    const strokes = (dr.strokes || []).filter(o => Array.isArray(o.p) && o.p.length >= 2).map(o => {
      const r = { id: o.id, k: o.k | 0, c: argb(o.c, o.o), w: o.w, st: !!o.st, d: !!o.d, p: o.p };
      if (o.q) r.q = o.q; if (o.ar) r.ar = true; if (o.fl) r.fl = true;
      return r;
    });
    let next = 1; texts.forEach(t => { next = Math.max(next, t.id + 1, (t.z || 0) + 1); }); images.forEach(m => { next = Math.max(next, m.id + 1, (m.z || 0) + 1); });
    strokes.forEach(s => { next = Math.max(next, s.id + 1); });
    const out = { markers: [], texts, images, fmt: 1, bg, nextId: next, view: { s: 1, x: 0, y: 0 }, strokes };
    if (Array.isArray(dr.start)) out.start = dr.start;
    return out;
  }

  // send lessons to the phone: pictures first, then the note; the lesson here goes once the phone has it
  let sendingDrafts = false;
  async function sendDrafts(ids) {
    if (!phone || !phone.ok) { toast("Connect your phone first (On phone → type the code).", true); return; }
    if (sendingDrafts) return;
    sendingDrafts = true;
    let sent = 0, lastId = "";
    try {
      for (const id of ids) {
        if (doc && doc.id === id) { finishEdit(); await saveDraft(doc); }
        const dr = await idb.get("drafts", id);
        if (!dr) continue;
        const names = {};
        let k = 0;
        for (const m of dr.images || []) {
          k++;
          busy("Sending \"" + dr.name + "\"… picture " + k + " of " + dr.images.length);
          const blob = await idb.get("blobs", m.key);
          if (blob) names[m.key] = (await upload(blob)).f;
        }
        busy("Sending \"" + dr.name + "\"…");
        const note = noteJson(dr, names);
        if (JSON.stringify(note).length > 900000) throw new Error("\"" + dr.name + "\" has too much text to send at once. Split it into two lessons.");
        const r = await req("imp", { n: dr.name, f: "", note }, 60000);
        lastId = r.id; sent++;
        if (doc && doc.id === id) closeDoc();
        await removeDraft(dr);
      }
      busy();
      if (sent) { toast(sent === 1 ? "Sent to your phone. It's with your notes now." : sent + " lessons sent to your phone."); tab("phone"); if (sent === 1 && lastId) openPhoneNote(lastId); }
    } catch (e) { busy(); toast((e && e.message) || "Couldn't send it.", true); }
    sendingDrafts = false;
    draftBanner();
  }
  function draftBanner() {
    const b = $("banner");
    if (!phone || !phone.ok || !drafts.length) { b.hidden = true; return; }
    $("bannert").textContent = drafts.length === 1 ? "1 lesson on this computer" : drafts.length + " lessons on this computer";
    b.hidden = false;
  }
  $("sendAll").onclick = async () => {
    if (await confirmIt("Send to your phone?", drafts.map(d => esc(d.name)).join(", ") + ". Each becomes a note on your phone, and leaves this computer.", "Send")) sendDrafts(drafts.map(d => d.id));
  };

  // ---- .bnote files: a plain zip with note.json and images/<file> (InkBeam on the phone opens these too)
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = u => { let c = 0xffffffff; for (let i = 0; i < u.length; i++) c = CRC[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  function zip(files) {   // [{ name, data: Uint8Array }] → Blob (stored, no compression)
    const te = new TextEncoder(), parts = [], central = [];
    let off = 0;
    for (const f of files) {
      const nm = te.encode(f.name), crc = crc32(f.data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true); h.setUint32(18, f.data.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, nm.length, true);
      parts.push(h.buffer, nm, f.data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true); c.setUint32(20, f.data.length, true); c.setUint32(24, f.data.length, true);
      c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
      central.push(c.buffer, nm);
      off += 30 + nm.length + f.data.length;
    }
    const size = central.reduce((a, b) => a + b.byteLength, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...central, e.buffer], { type: "application/octet-stream" });
  }
  async function unzip(buf) {   // → Map(name → Uint8Array); stored or deflated entries
    const u = new Uint8Array(buf), dv = new DataView(buf), out = new Map(), td = new TextDecoder();
    let e = -1; for (let i = u.length - 22; i >= Math.max(0, u.length - 70000); i--) if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error("bad");
    let p = dv.getUint32(e + 16, true);
    const n = dv.getUint16(e + 10, true);
    for (let k = 0; k < n; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("bad");
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), lo = dv.getUint32(p + 42, true);
      const name = td.decode(u.subarray(p + 46, p + 46 + nl));
      const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
      let data = u.slice(start, start + csize);
      if (method === 8) data = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
      else if (method !== 0) throw new Error("bad");
      out.set(name, data);
      p += 46 + nl + xl + cl;
    }
    return out;
  }
  async function saveFile(dr) {
    if (doc && doc.id === dr.id) { finishEdit(); await saveDraft(doc); dr = await idb.get("drafts", dr.id); }
    const names = {}, files = [];
    for (const m of dr.images || []) {
      const blob = await idb.get("blobs", m.key); if (!blob) continue;
      const name = uuid() + (blob.type === "image/png" ? ".png" : ".jpg");
      names[m.key] = name;
      files.push({ name: "images/" + name, data: new Uint8Array(await blob.arrayBuffer()) });
    }
    const note = noteJson(dr, names);
    note.name = dr.name;
    files.unshift({ name: "note.json", data: new TextEncoder().encode(JSON.stringify(note)) });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(zip(files));
    a.download = (dr.name.replace(/[^\p{L}\p{N} ._-]+/gu, "").trim() || "Lesson") + ".bnote";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    toast("Saved. On the phone: Settings → Notes & backups → Restore & import → Restore notes opens it, or open it here again.", false, 6000);
  }
  $("openFile").onclick = () => $("fileIn").click();
  $("fileIn").onchange = async () => {
    const f = $("fileIn").files[0]; $("fileIn").value = "";
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      const head = new Uint8Array(buf, 0, 8);
      if (String.fromCharCode(...head) === "IBENC001") throw new Error("This .bnote was saved by InkBeam on a phone. Open it there (Settings → Notes & backups → Restore & import), then edit it here from On phone.");
      const z = await unzip(buf);
      const nj = z.get("note.json"); if (!nj) throw new Error("bad");
      const note = JSON.parse(new TextDecoder().decode(nj));
      const dr = { id: "d" + uid(), name: note.name || f.name.replace(/\.bnote$/i, ""), created: Date.now(), modified: Date.now(), nextId: note.nextId || 1, texts: [], images: [] };
      const b = note.bg || {};
      dr.bg = Object.assign({}, BG0, { type: b.type ?? 1, sp: b.sp ?? 32, op: b.op ?? 0.35, c: hex(b.c ?? 0xff4a90d9), pm: b.pm ? 1 : 0, pw: b.pw ?? 612, ph: b.ph ?? 792, pc: b.pc ?? 1, paper: hex(b.pp ?? 0xffffffff) });
      for (const t of note.texts || []) dr.texts.push({ id: t.id, t: t.t || "", x: t.x, y: t.y, s: t.s || 22, c: hex(t.c ?? 0xff202124), o: ((t.c ?? -1) >>> 24) || 255, b: !!t.b, i: !!t.i, u: !!t.u, k: !!t.k, fn: t.fn | 0, al: t.al | 0, bw: t.bw || 0, pv: !!t.pv, z: t.z ?? t.id });
      for (const m of note.images || []) {
        const data = z.get("images/" + m.f); if (!data) continue;
        const key = "b" + uid();
        await idb.put("blobs", new Blob([data], { type: /\.png$/i.test(m.f) ? "image/png" : "image/jpeg" }), key);
        dr.images.push({ id: m.id, key, x: m.x, y: m.y, w: m.w, h: m.h, z: m.z ?? m.id, ps: m.ps || 0, pn: m.pn || 0 });
      }
      if (Array.isArray(note.start) && note.start.length === 4) dr.start = note.start;
      if ((note.strokes || []).length) toast("Handwriting in that file isn't shown here yet: it's kept when you send it to the phone.", false, 6000);
      await idb.put("drafts", dr); await loadDrafts(); openDraft(dr.id);
    } catch (e) { toast(e && e.message && e.message !== "bad" ? e.message : "That file can't be opened here.", true, 7000); }
  };

  // ---- the ⋯ menu for the open note
  $("noteMore").onclick = e => {
    if (!doc) return;
    const b = e.currentTarget.getBoundingClientRect();
    const ex = [["Export as PDF", () => exportNote("pdf")], [doc.bg.pm ? "Export this page as a picture" : "Export as a picture", () => exportNote("png")], "-"];
    if (doc.kind === "draft") { const dr = drafts.find(x => x.id === doc.id); if (dr) draftMenu(dr, b.left, b.bottom, ex); return; }
    const n = phoneLs && (phoneLs.notes || []).find(x => x.id === doc.id);
    if (n) noteMenu(n, b.left, b.bottom, ex); else menu(b.left, b.bottom, ex.slice(0, 2));
  };

  // ======================================================================== the page: paper, lines, pages
  const PAPERS = ["#ffffff", "#fffaf0", "#f3efe4", "#eaf2fb", "#eef7ee", "#202124", "#0e1a2b"];
  const LINECOLORS = ["#4a90d9", "#9aa0a6", "#e57373", "#81c784", "#ffb74d", "#202124"];
  function swatches(box, list, key) {
    box.innerHTML = "";
    for (const c of list) {
      const b = document.createElement("button"); b.type = "button"; b.className = "swatch"; b.style.background = c; b.style.borderColor = "#3d5370";
      b.dataset.c = c; b.setAttribute("aria-label", c); b.onclick = () => setBg({ [key]: c });
      box.appendChild(b);
    }
    const inp = document.createElement("input"); inp.type = "color"; inp.title = "Another color";
    inp.onchange = () => setBg({ [key]: inp.value });
    box.appendChild(inp);
  }
  swatches($("paperSw"), PAPERS, "paper");
  swatches($("lineSw"), LINECOLORS, "c");
  function setBg(b) {
    if (!doc || doc.ro) return;
    let any = false; for (const k in b) if (doc.bg[k] !== b[k]) any = true;
    if (!any) return;
    change([{ k: "bg", b }]);
    if (doc.kind === "draft") saveDraftSoon(doc);
    pageUi();
  }
  // "Page lines are turned off on the big screen": only for a phone note with a line style picked, while the
  // big screen is connected with its Page lines off
  function linesNote() {
    const el = $("linesOff"); if (!el) return;
    el.hidden = !(phone && phone.ok && phone.ln === 0 && doc && doc.kind === "phone" && doc.bg && doc.bg.type);
  }
  function pageUi() {
    linesNote();
    if (!doc) return;
    const bg = doc.bg;
    $("paperSw").querySelectorAll(".swatch").forEach(x => x.setAttribute("aria-pressed", x.dataset.c === bg.paper));
    $("lineSw").querySelectorAll(".swatch").forEach(x => x.setAttribute("aria-pressed", x.dataset.c === bg.c));
    $("lineType").value = String(bg.type === 5 ? 2 : bg.type);
    $("lineSp").value = bg.sp;
    $("pageDlg").querySelectorAll("input[name=pm]").forEach(r => { r.checked = String(bg.pm ? 1 : 0) === r.value; });
    $("pagesRow").hidden = !bg.pm;
    $("pgN").textContent = bg.pc || 1;
  }
  $("pageBtn").onclick = () => { if (!doc || doc.ro) return; finishEdit(); pageUi(); $("pageDlg").showModal(); };
  $("lineType").onchange = () => setBg({ type: +$("lineType").value });
  $("lineSp").onchange = () => setBg({ sp: +$("lineSp").value });
  $("pageDlg").querySelectorAll("input[name=pm]").forEach(r => r.onchange = () => setBg(r.value === "1" ? { pm: 1, pw: doc.bg.pw || 612, ph: doc.bg.ph || 792, pc: Math.max(1, doc.bg.pc || 1) } : { pm: 0 }));
  $("pgMore").onclick = () => setBg({ pc: (doc.bg.pc || 1) + 1 });
  $("pgLess").onclick = () => {
    const bg = doc.bg, n = bg.pc || 1;
    if (n <= 1) return;
    // only an empty last page goes: things on it would end up off the paper
    const top = (n - 1) * (bg.ph + 28);
    let used = false;
    doc.texts.forEach(t => { if (t.y + t.h > top) used = true; });
    doc.images.forEach(m => { if (m.y + m.h > top) used = true; });
    doc.strokes.forEach(st => { if (st.maxy > top) used = true; });
    if (used) { toast("The last page has things on it. Move or delete them first.", true); return; }
    setBg({ pc: n - 1 });
  };

  // ======================================================================== Start here
  $("startBtn").onclick = () => {
    if (!doc || doc.ro) return;
    finishEdit();
    const d = doc;
    if (d.start) {   // already set: show it
      const s = d.start;
      const k = Math.min((W - 80) / s.w, (H - 100) / s.h);
      setView({ s: k, x: (W - s.w * k) / 2 - s.x * k, y: (H - s.h * k) / 2 - s.y * k + 10 });
      selOnly({ kind: "s", id: 0 });
      toast("Drag its edge to move it, its corner to resize. Delete removes it.");
      return;
    }
    // a frame the shape of the big screen, in the middle of what's showing (on pages: as wide as the paper)
    const asp = d.asp || 16 / 9;
    const vl = -view.x / view.s, vt = -view.y / view.s, vw = W / view.s, vh = H / view.s;
    let w = d.bg.pm ? d.bg.pw : vw * 0.7, h = w / asp;
    if (h > vh * 0.75) { h = vh * 0.75; w = h * asp; }
    const x = d.bg.pm ? (d.bg.pw - w) / 2 : vl + (vw - w) / 2, y = vt + (vh - h) / 2;
    change([{ k: "start", r: [x, y, w, h] }]);
    selOnly({ kind: "s", id: 0 });
    toast("When this note opens with a big screen connected, the screen starts here.", false, 5000);
  };

  // ======================================================================== copy, cut, paste, duplicate
  let clip = null, pasteN = 0;
  const inField = t => t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName);
  function clipOf() {
    const items = [];
    for (const k of sel) {
      if (k.kind === "t") { const t = doc.texts.get(k.id); if (t && !Array.isArray(t.mx)) items.push({ t: "t", s: textState(t) }); }
      else if (k.kind === "i") { const m = doc.images.get(k.id); if (m) items.push({ t: "i", f: m.f, key: m.key, x: m.x, y: m.y, w: m.w, h: m.h, nw: m.nw, nh: m.nh }); }
    }
    return items.length ? { items, text: items.filter(i => i.t === "t").map(i => i.s.t).join("\n\n") } : null;
  }
  function onCopy(e, cut) {
    if (!doc || editing || inField(e.target)) return;
    const c = clipOf(); if (!c) return;
    e.preventDefault();
    clip = c; pasteN = 0;
    e.clipboardData.setData("text/plain", c.text || " ");
    if (cut) deleteSel();
  }
  addEventListener("copy", e => onCopy(e, false));
  addEventListener("cut", e => { if (doc && !doc.ro) onCopy(e, true); });
  // a picture in this note's kind of storage: a file on the phone, or a copy kept in this browser
  async function picFor(d, it) {
    if (d.kind === "phone") {
      if (it.f) return { f: it.f };
      const blob = await idb.get("blobs", it.key); if (!blob) throw new Error("A picture is missing.");
      return { f: (await upload(blob)).f };
    }
    let blob = it.key ? await idb.get("blobs", it.key) : null;
    if (!blob) blob = await (await fetch(await picUrl(d, { f: it.f }))).blob();
    const key = "b" + uid(); await idb.put("blobs", blob, key);
    picCache.set(key, Promise.resolve(URL.createObjectURL(blob)));
    return { key };
  }
  async function pasteClip(c, off) {
    const d = doc;
    if (!d || d.ro || !c) return;
    const steps = [];
    try {
      for (const it of c.items) {
        if (it.t === "t") steps.push({ k: "tx", id: 0, s: Object.assign({}, it.s, { x: it.s.x + off, y: it.s.y + off }) });
        else {
          if (it.f == null || d.kind === "draft") busy("Copying the picture…");
          const pic = await picFor(d, it);
          steps.push(Object.assign({ k: "img", x: it.x + off, y: it.y + off, w: it.w, h: it.h, ps: 0, pn: 0, nw: it.nw, nh: it.nh }, pic));
        }
      }
    } catch (e) { toast((e && e.message) || "Couldn't paste that.", true); }
    busy();
    if (doc !== d || !steps.length) return;
    const before = new Set([...d.texts.keys(), ...d.images.keys()]);
    change(steps);
    sel.clear();
    d.texts.forEach(t => { if (!before.has(t.id)) sel.add({ kind: "t", id: t.id }); });
    d.images.forEach(m => { if (!before.has(m.id)) sel.add({ kind: "i", id: m.id }); });
    styleBar(); dirty = true;
  }
  function duplicateSel() { const c = clipOf(); if (c) pasteClip(c, 20); }

  // ======================================================================== export: a PDF or a picture, saved to this computer
  // Drawn with the same code as the screen (private notes and the Start here frame left out), sheet by sheet on pages.
  function renderRect(r, s) {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(r.w * s)); c.height = Math.max(1, Math.round(r.h * s));
    const keep = { ctx, view, W, H, dpr };
    ctx = c.getContext("2d"); view = { s, x: -r.l * s, y: -r.t * s }; W = c.width; H = c.height; dpr = 1; exporting = true;
    try { drawPage(); } finally { ctx = keep.ctx; view = keep.view; W = keep.W; H = keep.H; dpr = keep.dpr; exporting = false; dirty = true; }
    return c;
  }
  // every picture loaded (they arrive from the phone a moment after a note opens)
  function picturesReady(d) {
    return Promise.all([...d.images.values()].map(m => new Promise(res => {
      const t0 = Date.now();
      const wait = () => { if ((m.el && m.el.complete && m.el.naturalWidth) || Date.now() - t0 > 20000) res(); else setTimeout(wait, 120); };
      wait();
    })));
  }
  const blobOf = (c, type, q) => new Promise(r => c.toBlob(r, type, q));
  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  // a small PDF: one JPG per page, sized in points (page units are points, like the phone's PDFs)
  function makePdf(pages) {   // [{ w, h, jpg: Uint8Array, iw, ih }]
    const te = new TextEncoder(), parts = [], offs = [];
    let len = 0;
    const put = x => { const b = typeof x === "string" ? te.encode(x) : x; parts.push(b); len += b.length; };
    const obj = (n, body, stream) => {
      offs[n] = len; put(n + " 0 obj\n" + body);
      if (stream) { put("\nstream\n"); put(stream); put("\nendstream"); }
      put("\nendobj\n");
    };
    put(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));   // %PDF-1.4
    const n = pages.length;
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
    obj(2, "<< /Type /Pages /Kids [" + pages.map((_, k) => (3 + k * 3) + " 0 R").join(" ") + "] /Count " + n + " >>");
    pages.forEach((p, k) => {
      const pg = 3 + k * 3, ct = pg + 1, im = pg + 2, w = p.w.toFixed(2), h = p.h.toFixed(2);
      obj(pg, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + w + " " + h + "] /Resources << /XObject << /Im0 " + im + " 0 R >> >> /Contents " + ct + " 0 R >>");
      const draw = te.encode("q " + w + " 0 0 " + h + " 0 0 cm /Im0 Do Q");
      obj(ct, "<< /Length " + draw.length + " >>", draw);
      obj(im, "<< /Type /XObject /Subtype /Image /Width " + p.iw + " /Height " + p.ih + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + p.jpg.length + " >>", p.jpg);
    });
    const xref = len, count = 3 + n * 3;
    let x = "xref\n0 " + count + "\n0000000000 65535 f \n";
    for (let i = 1; i < count; i++) x += String(offs[i]).padStart(10, "0") + " 00000 n \n";
    put(x + "trailer\n<< /Size " + count + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
    return new Blob(parts, { type: "application/pdf" });
  }
  async function exportNote(kind) {
    const d = doc;
    if (!d) return;
    finishEdit();
    const name = (d.name || "Note").replace(/[^\p{L}\p{N} ._-]+/gu, "").trim() || "Note";
    try {
      busy("Getting the pictures ready…");
      await picturesReady(d);
      busy(kind === "pdf" ? "Making the PDF…" : "Making the picture…");
      let rects;
      if (d.bg.pm) {
        const n = d.bg.pc || 1, step = d.bg.ph + 28;
        const all = Array.from({ length: n }, (_, i) => ({ l: 0, t: i * step, w: d.bg.pw, h: d.bg.ph, i }));
        if (kind === "pdf") rects = all;
        else { const cy = (H / 2 - view.y) / view.s; rects = [all[clamp(Math.floor(cy / step), 0, n - 1)]]; }
      } else {
        const c = contentRect(), m = 24;
        rects = [{ l: c.l - m, t: c.t - m, w: c.r - c.l + m * 2, h: c.b - c.t + m * 2 }];
      }
      if (kind === "png") {
        const r = rects[0], s = Math.min(2, 8000 / Math.max(r.w, r.h));
        const blob = await blobOf(renderRect(r, s), "image/png");
        download(blob, name + (d.bg.pm && (d.bg.pc || 1) > 1 ? " - page " + (r.i + 1) : "") + ".png");
      } else {
        const pages = [];
        for (const r of rects) {
          const s = Math.min(2.5, 5000 / Math.max(r.w, r.h));   // about 200 dots per inch on a letter page
          const c = renderRect(r, s);
          const jpg = new Uint8Array(await (await blobOf(c, "image/jpeg", 0.9)).arrayBuffer());
          pages.push({ w: r.w, h: r.h, jpg, iw: c.width, ih: c.height });
        }
        download(makePdf(pages), name + ".pdf");
      }
      busy();
      toast(d.texts && [...d.texts.values()].some(t => t.pv) ? "Saved to your computer. Private notes were left out." : "Saved to your computer.");
    } catch (e) { busy(); toast("Couldn't export it: " + ((e && e.message) || e), true); }
  }

  // ======================================================================== start
  $("code").addEventListener("input", () => {
    const c = $("code").value.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 3);
    $("code").value = c; $("cmsg").className = ""; $("cmsg").textContent = "";
    if (SHORT.test(c)) connectCode(c);
    else if (c.length === 3) { $("cmsg").className = "err"; $("cmsg").textContent = "That code doesn't look right. Check it on your phone."; }
  });
  $("reconnect").onclick = () => { try { const s = JSON.parse(LS.getItem("desk.phone") || "null"); const r = s && parseX(s.x); if (r) start(r); } catch (_) {} };
  $("hintX").onclick = () => { $("hint").hidden = true; LS.setItem("desk.seenMoveHint", "1"); };
  $("helpBtn").onclick = () => $("help").showModal();
  $("disconnect").onclick = () => { stop(); toast("Disconnected. Your phone keeps everything."); };
  addEventListener("beforeunload", e => { if (queue.length || sendingDrafts || draftTimers.size) { e.preventDefault(); e.returnValue = ""; } });

  // install as an app
  let installEvt = null;
  addEventListener("beforeinstallprompt", e => { e.preventDefault(); installEvt = e; $("install").hidden = false; });
  $("install").onclick = async () => { if (!installEvt) return; installEvt.prompt(); try { await installEvt.userChoice; } catch (_) {} installEvt = null; $("install").hidden = true; };
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("desk-sw.js", { scope: "./" }).catch(() => {});

  showConnect();
  loadDrafts();
  if (!LS.getItem("desk.seenHelp")) { LS.setItem("desk.seenHelp", "1"); setTimeout(() => $("help").showModal(), 400); }
  setConn("", "Not connected");
  // straight back to the phone allowed last time ("Always allow")
  try {
    const s = JSON.parse(LS.getItem("desk.phone") || "null"), r = s && parseX(s.x);
    if (r && getToken(r.room)) start(r);
  } catch (_) {}
  window.InkDesk = { get doc() { return doc; }, selSize: () => sel.size, change, apply, noteJson, zip, unzip, onLine };   // for tests
})();
