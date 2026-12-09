// InkBeam cloud relay, the computer's side (inkbeam.app/connect).
//
// Used when this computer can't reach the phone on the local network. It connects to the relay, does the key exchange
// with the phone's public key (which came from pairing, never from the relay), and from then on everything is
// end-to-end encrypted: the relay only passes scrambled bytes along. The monitor page talks through it as if it were
// the phone's own WebSocket (see socket()), and fetches pictures, PDF pages and fonts with get().
//
// Message format, after decryption: first byte 0 = text (JSON messages separated by "\n"), 1 = a piece of a file
// [1][request id: 4][piece: 2][pieces: 2][bytes]. Sealed: [epoch][12-byte IV][AES-GCM ciphertext]; epoch 0 = this
// screen's own key, 1–255 = the room key the phone gives every screen it allowed.
(function (root) {
  "use strict";
  const subtle = root.crypto.subtle;
  const te = new TextEncoder(), td = new TextDecoder();
  const b64 = u8 => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
  const unb64 = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const r = atob(s); const u = new Uint8Array(r.length); for (let i = 0; i < r.length; i++) u[i] = r.charCodeAt(i); return u; };
  const INFO = te.encode("InkBeam relay v1");

  async function seal(key, epoch, plain) {
    const iv = root.crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
    const out = new Uint8Array(13 + ct.length);
    out[0] = epoch; out.set(iv, 1); out.set(ct, 13);
    return out;
  }
  async function open(key, sealed) {
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: sealed.subarray(1, 13) }, key, sealed.subarray(13)));
  }
  function textPlain(s) { const t = te.encode(s); const u = new Uint8Array(t.length + 1); u.set(t, 1); return u; }

  /**
   * opts: base ("wss://relay.inkbeam.app"), room, pk (the phone's public key), code (monitor code), device (token or ""),
   * df (this computer tried the phone directly and it didn't answer), onState(state, info), onQuota(left, running),
   * onLimit(), storeDevice(token, keep).
   * States: "connecting", "waiting" (no phone in the room), "open" (the phone accepted the code), "bad" (wrong or old
   * code), "limit" (free minutes used up), "closed" (stop() was called).
   */
  class InkRelay {
    constructor(opts) {
      this.o = opts;
      this.ws = null; this.state = ""; this.stopped = false; this.fails = 0;
      this.key = null; this.room = new Map();   // epoch -> room key
      this.cid = 0; this.rid = 0; this.reqs = new Map();
      this.sock = null; this.early = [];
      this.quota = null;
      this.chain = Promise.resolve();   // messages are handled one at a time, in order (decrypting is asynchronous)
    }

    start() { this.stopped = false; this.connect(); }
    stop() { this.stopped = true; this.setState("closed"); const w = this.ws; this.ws = null; if (w) try { w.close(); } catch (_) {} }
    /** Starts over with a fresh connection (the monitor page reconnecting). */
    restart() { const w = this.ws; this.ws = null; if (w) { w.onclose = null; try { w.close(); } catch (_) {} } this.dropSocket(); this.connect(); }

    setState(s, info) { this.state = s; try { this.o.onState && this.o.onState(s, info); } catch (_) {} }

    connect() {
      if (this.stopped) return;
      this.setState("connecting");
      this.key = null; this.room.clear(); this.cid = 0;
      let ws;
      try { ws = new WebSocket((this.o.base || "wss://relay.inkbeam.app") + "/ws?room=" + this.o.room + "&role=screen"); }
      catch (e) { this.retry(); return; }
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      // Keep-alive: the relay answers "ping" with "pong" itself, without waking the phone's room (so it costs nothing).
      // No answer for 25 s means the link is dead (Wi-Fi dropped, laptop slept): start over. The phone doesn't send
      // heartbeats over the relay any more, so this is how a dead link is noticed.
      let lastIn = Date.now();
      const ping = setInterval(() => {
        if (ws.readyState !== 1) return;
        if (Date.now() - lastIn > 25000) {   // (a dead link can take a minute to report closing: don't wait for it)
          clearInterval(ping); ws.onclose = null;
          try { ws.close(); } catch (_) {}
          if (this.ws === ws) { this.ws = null; this.dropSocket(); this.retry(); }
          return;
        }
        try { ws.send("ping"); } catch (_) {}
      }, 10000);
      ws.onmessage = e => { lastIn = Date.now(); if (this.ws === ws) this.chain = this.chain.then(() => this.ws === ws && this.onMessage(e.data)).catch(() => {}); };
      ws.onclose = e => {
        clearInterval(ping);
        if (this.ws !== ws) return;
        this.ws = null;
        this.dropSocket();
        if (e.code === 4002) { this.setState("limit"); return; }   // free minutes used up
        if (e.code === 4001) { this.setState("bad", "refused"); return; }   // removed on the phone
        this.retry();
      };
      ws.onerror = () => {};
    }

    /** Back off 1, 2, 4 … 30 s (plus jitter), keeping the same room. */
    retry() {
      if (this.stopped || this.state === "limit" || this.state === "bad") return;
      this.setState("connecting");
      const wait = Math.min(30000, 1000 * 2 ** Math.min(5, this.fails++));
      setTimeout(() => { if (!this.ws && !this.stopped) this.connect(); }, wait + Math.random() * wait / 3);
    }

    async onMessage(data) {
      if (typeof data === "string") {
        if (data === "pong") return;
        let m; try { m = JSON.parse(data); } catch (_) { return; }
        switch (m.t) {
          case "welcome": this.cid = m.cid; this.myIp = m.ip; if (m.phone) await this.hello(); else this.setState("waiting"); break;
          case "phone": if (m.on) await this.hello(); else { this.key = null; this.dropSocket(); this.setState("waiting"); } break;
          case "quota": this.quota = m; try { this.o.onQuota && this.o.onQuota(m.left, m.run); } catch (_) {} break;
          case "limit": this.setState("limit"); try { this.o.onLimit && this.o.onLimit(); } catch (_) {} break;
        }
        return;
      }
      const b = new Uint8Array(data);
      if (b.length < 30) return;
      const ep = b[0];
      const key = ep === 0 ? this.key : this.room.get(ep);
      if (!key) return;
      let plain;
      try { plain = await open(key, b); } catch (_) { return; }
      if (plain[0] === 0) { for (const line of td.decode(plain.subarray(1)).split("\n")) if (line) await this.onLine(line); }
      else if (plain[0] === 1) this.onPiece(plain);
    }

    /** Key exchange with the phone, then "open" with the monitor code. */
    async hello() {
      const ws = this.ws;
      if (!ws) return;
      const kp = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
      const salt = root.crypto.getRandomValues(new Uint8Array(16));
      const phone = await subtle.importKey("spki", unb64(this.o.pk), { name: "ECDH", namedCurve: "P-256" }, false, []);
      const bits = await subtle.deriveBits({ name: "ECDH", public: phone }, kp.privateKey, 256);
      const hk = await subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
      const key = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: INFO }, hk, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      if (this.ws !== ws) return;
      this.key = key; this.room.clear();
      ws.send(JSON.stringify({ t: "key", pk: b64(new Uint8Array(await subtle.exportKey("spki", kp.publicKey))), salt: b64(salt) }));
      await this.sendRaw(JSON.stringify({ t: "open", c: this.o.code || "", d: (typeof this.o.device === "function" ? this.o.device() : this.o.device) || "", ua: root.navigator ? navigator.userAgent : "", df: !!this.o.df }));
    }

    async sendRaw(text) {
      const ws = this.ws, key = this.key;
      if (!ws || ws.readyState !== 1 || !key) return false;
      ws.send(await seal(key, 0, textPlain(text)));
      return true;
    }

    async onLine(line) {
      if (line.startsWith('{"t":"gk"')) {
        const m = JSON.parse(line);
        this.room.set(m.e, await subtle.importKey("raw", unb64(m.k), "AES-GCM", false, ["decrypt"]));
        for (const e of [...this.room.keys()]) if (e !== m.e && this.room.size > 2) this.room.delete(e);
        return;
      }
      if (line.startsWith('{"t":"got"')) { const m = JSON.parse(line); const r = this.reqs.get(m.r); if (r) r.meta(m); return; }
      if (line === '{"t":"opened"}') { this.fails = 0; this.setState("open"); this.openSocket(); return; }
      if (line === '{"t":"bad"}') {   // wrong or old monitor code: stop (the connect page asks for a fresh code)
        this.stopped = true; const w = this.ws; this.ws = null; if (w) try { w.close(); } catch (_) {}
        this.dropSocket(); this.setState("bad", "code"); return;
      }
      // everything else is for the monitor page
      if (this.sock && this.sock.live) this.sock.deliver(line);
      else this.early.push(line);
    }

    onPiece(p) {
      const rid = ((p[1] << 24) | (p[2] << 16) | (p[3] << 8) | p[4]) >>> 0;
      const r = this.reqs.get(rid);
      if (r) r.piece((p[5] << 8) | p[6], (p[7] << 8) | p[8], p.subarray(9));
    }

    /** A file from the phone: "/page", "/img/<name>", "/font/<n>", "/pdf". Resolves to { blob, type, name }. */
    get(path, timeoutMs) {
      return new Promise((resolve, reject) => {
        const rid = (++this.rid) >>> 0;
        let parts = null, have = 0, meta = null;
        const done = (err, v) => { clearTimeout(t); this.reqs.delete(rid); err ? reject(err) : resolve(v); };
        const t = setTimeout(() => done(new Error("Your phone didn't answer")), timeoutMs || 90000);
        const finish = () => { if (meta && parts && have === parts.length) done(null, { blob: new Blob(parts, { type: meta.type }), type: meta.type, name: meta.name }); };
        this.reqs.set(rid, {
          meta: m => { if (m.err) { done(new Error(m.err)); return; } meta = m; if (!parts) parts = new Array(m.n); finish(); },
          piece: (i, n, bytes) => { if (!parts) parts = new Array(n); if (!parts[i]) { parts[i] = bytes.slice(); have++; } finish(); },
        });
        this.sendRaw(JSON.stringify({ t: "get", r: rid, p: path })).then(ok => { if (!ok) done(new Error("Not connected")); });
      });
    }

    // ---- what the monitor page uses instead of new WebSocket(...)
    socket() {
      const relay = this;
      const s = {
        readyState: 0, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(text) { if (s.readyState === 1) relay.sendRaw(text); },
        close() { if (s.readyState === 3) return; s.readyState = 3; if (relay.sock === s) { relay.sock = null; relay.restart(); } },
        deliver(line) { try { s.onmessage && s.onmessage({ data: line }); } catch (_) {} },
      };
      if (this.sock && this.sock !== s) this.dropSocket();
      this.sock = s;
      if (this.state === "open") setTimeout(() => this.openSocket(), 0);
      return s;
    }
    openSocket() {
      const s = this.sock;
      if (!s || s.readyState !== 0) return;
      s.readyState = 1;
      try { s.onopen && s.onopen({}); } catch (_) {}
      // what the phone said before the page was listening, on the next turn (after its onopen has set things up)
      setTimeout(() => {
        if (this.sock !== s || s.readyState !== 1) return;
        const early = this.early; this.early = [];
        for (const line of early) s.deliver(line);
        s.live = true;
      }, 0);
    }
    dropSocket() {
      const s = this.sock;
      this.sock = null; this.early = [];
      if (!s || s.readyState === 3) return;
      s.readyState = 3;
      try { s.onclose && s.onclose({ code: 1006 }); } catch (_) {}
    }
  }

  root.InkRelay = InkRelay;
  root.InkRelayUtil = { b64, unb64 };
})(typeof window !== "undefined" ? window : globalThis);
