/* ==========================================================
   Super Smash Trash - servidor de salas na Cloudflare (grátis)
   Mesmo protocolo do servidor Node (pasta servidor/):
   - salas por código, até 4 jogadores (1 anfitrião + 3 convidados)
   - a entrada do convidado ("i") vai só para o anfitrião; o resto vai para todos
   A sala fica num Durable Object, que a Cloudflare cria perto de quem abre
   a sala primeiro (para jogadores no Brasil: São Paulo / Rio).
   ========================================================== */
import { DurableObject } from "cloudflare:workers";

/* lógica pura da sala (não depende da Cloudflare) */
export class RoomCore {
  constructor() {
    this.peers = new Map();
    this.host = null;
    this.n = 1;
  }
  others(c) {
    return [...this.peers.values()].filter((p) => p !== c);
  }
  /* devolve o texto do erro (string) ou o objeto do jogador */
  open(sock, role) {
    if (role === "host") {
      if (this.host) return "CÓDIGO EM USO";
    } else {
      if (!this.host) return "SALA NÃO ENCONTRADA";
      if (this.peers.size >= 4) return "SALA CHEIA";
    }
    const c = { id: "p" + this.n++, sock, role, presence: {}, cnt: 0, t0: Date.now() };
    if (role === "host") this.host = c;
    this.peers.set(c.id, c);
    const snap = {};
    for (const p of this.peers.values()) if (p !== c) snap[p.id] = p.presence;
    sock.send(JSON.stringify({ t: "hello", id: c.id, peers: snap }));
    this.others(c).forEach((p) => p.sock.send(JSON.stringify({ t: "join", id: c.id })));
    return c;
  }
  message(c, raw) {
    if (!this.peers.has(c.id) || typeof raw !== "string" || raw.length > 65536) return;
    const now = Date.now();
    if (now - c.t0 > 1000) {
      c.t0 = now;
      c.cnt = 0;
    }
    if (++c.cnt > 300) return;
    let o;
    try {
      o = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (o.t === "ping") return c.sock.send(JSON.stringify({ t: "pong", n: o.n }));
    if (o.t !== "p" || !o.d || typeof o.d !== "object") return;
    Object.assign(c.presence, o.d);
    const keys = Object.keys(o.d), msg = JSON.stringify({ t: "p", id: c.id, d: o.d });
    if (keys.length === 1 && keys[0] === "i") {
      if (this.host && this.host !== c) this.host.sock.send(msg);
    } else this.others(c).forEach((p) => p.sock.send(msg));
  }
  close(c) {
    if (!this.peers.has(c.id)) return;
    this.peers.delete(c.id);
    if (c === this.host) {
      this.others(c).forEach((p) => {
        try {
          p.sock.send(JSON.stringify({ t: "leave", id: c.id }));
          p.sock.close(1000, "host saiu");
        } catch (e) {}
      });
      this.peers.clear();
      this.host = null;
    } else this.others(c).forEach((p) => {
      try {
        p.sock.send(JSON.stringify({ t: "leave", id: c.id }));
      } catch (e) {}
    });
  }
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new RoomCore();
  }
  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Use WebSocket", { status: 426 });
    const role = new URL(request.url).searchParams.get("role") === "host" ? "host" : "guest";
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const c = this.core.open(server, role);
    if (typeof c === "string") {
      server.send(JSON.stringify({ t: "err", m: c }));
      server.close(1000, "erro");
      return new Response(null, { status: 101, webSocket: client });
    }
    server.addEventListener("message", (ev) => this.core.message(c, ev.data));
    server.addEventListener("close", () => this.core.close(c));
    server.addEventListener("error", () => this.core.close(c));
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/r\/([a-z0-9_]{3,16})$/i);
    if (!m) {
      return new Response("Super Smash Trash - servidor de salas OK\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" },
      });
    }
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Use WebSocket", { status: 426 });
    return env.ROOM.get(env.ROOM.idFromName(m[1].toLowerCase())).fetch(request);
  },
};
