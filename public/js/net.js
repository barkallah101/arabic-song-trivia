// WebSocket with automatic reconnect and a shared clock with the server.
export class Net {
  constructor({ onOpen, onMessage, onStatus }) {
    this.handlers = { onOpen, onMessage, onStatus };
    this.socket = null;
    this.queue = [];
    this.samples = [];
    this.offset = 0;
    this.retry = 0;
    this.lastHeard = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.check();
    });
    window.addEventListener('online', () => this.check());
    setInterval(() => this.ping(), 12000);
  }

  get open() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  connect() {
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.retryTimer);
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.socket = socket;
    socket.onopen = () => {
      if (socket !== this.socket) return;
      this.retry = 0;
      this.lastHeard = Date.now();
      this.samples = [];
      for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 120);
      this.handlers.onStatus(true);
      this.handlers.onOpen();
      this.queue.splice(0).forEach((m) => this.send(m));
    };
    socket.onmessage = (event) => {
      if (socket !== this.socket) return;
      this.lastHeard = Date.now();
      const msg = JSON.parse(event.data);
      if (msg.type === 'pong') return this.sync(msg);
      if (msg.serverNow && !this.samples.length) this.offset = msg.serverNow - Date.now();
      this.handlers.onMessage(msg);
    };
    socket.onclose = () => {
      if (socket !== this.socket) return;
      this.socket = null;
      this.handlers.onStatus(false);
      this.retryTimer = setTimeout(() => this.connect(), Math.min(5000, 400 * 2 ** this.retry++));
    };
  }

  // A phone coming back from another app often holds a dead socket that still looks open.
  check() {
    if (!this.socket) return this.connect();
    if (!this.open) return;
    const asked = Date.now();
    this.ping();
    setTimeout(() => {
      if (this.lastHeard < asked) this.drop();
    }, 3000);
  }

  drop() {
    const old = this.socket;
    this.socket = null;
    old?.close();
    this.handlers.onStatus(false);
    this.connect();
  }

  send(msg) {
    if (this.open) this.socket.send(JSON.stringify(msg));
    else {
      this.queue.push(msg);
      this.connect();
    }
  }

  ping() {
    if (this.open) this.socket.send(JSON.stringify({ type: 'ping', t: Date.now() }));
  }

  sync({ t, now }) {
    const rtt = Date.now() - t;
    this.samples.push({ rtt, offset: now + rtt / 2 - Date.now() });
    if (this.samples.length > 8) this.samples.shift();
    this.offset = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).offset;
  }

  serverNow() {
    return Date.now() + this.offset;
  }
}
