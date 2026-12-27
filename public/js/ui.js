// DOM helpers and the few drawn things. Player names and song titles only ever
// enter the page as text nodes, never as HTML.

/** h('button.btn.primary', { onclick }, ...children) */
export function h(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  el.classList.add(...classes);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) el[key] = value;
    else if (key === 'class') el.classList.add(...value.split(' ').filter(Boolean));
    else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'hidden') continue;
    else el.setAttribute(key, value);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  // Set after the attributes so a range input knows its bounds before its value.
  for (const key of ['value', 'checked', 'disabled', 'hidden']) if (key in props) el[key] = props[key];
  return el;
}

/** A button that needs two taps, for things that cannot be undone. */
export function confirmButton(spec, label, sure, action, ariaLabel) {
  let armed = 0;
  const button = h(`button.${spec}`, {
    type: 'button',
    ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
    onclick: () => {
      if (armed) {
        clearTimeout(armed);
        armed = 0;
        button.textContent = label;
        button.classList.remove('armed');
        return action();
      }
      button.textContent = sure;
      button.classList.add('armed');
      armed = setTimeout(() => {
        armed = 0;
        button.textContent = label;
        button.classList.remove('armed');
      }, 3000);
    },
  }, label);
  return button;
}

const reel = (x, side) => `
  <circle class="tape ${side}" cx="${x}" cy="102" r="24"/>
  <g transform="translate(${x} 102)"><g class="hub">
    <circle r="14"/>
    ${[0, 60, 120, 180, 240, 300].map((a) => `<path d="M0 -14V-6" transform="rotate(${a})"/>`).join('')}
  </g></g>`;

/** The signature piece: a cassette whose tape runs from one reel to the other as time passes. */
export function cassette(text) {
  const holder = document.createElement('div');
  // Static markup only; the label is filled in with textContent below.
  holder.innerHTML = `<svg class="cassette" viewBox="0 0 320 204" role="img" direction="ltr">
    <rect class="shell" x="4" y="4" width="312" height="196" rx="18"/>
    <rect class="sticker" x="22" y="18" width="276" height="140" rx="10"/>
    <path class="stripe" d="M22 58H298"/>
    <text x="160" y="47" text-anchor="middle"></text>
    <rect class="window" x="52" y="64" width="216" height="76" rx="38"/>
    ${reel(100, 'left')}${reel(220, 'right')}
    <path class="foot" d="M68 200L86 170H234L252 200"/>
    <circle class="screw" cx="18" cy="182" r="4"/><circle class="screw" cx="302" cy="182" r="4"/>
    <circle class="screw" cx="128" cy="186" r="4"/><circle class="screw" cx="192" cy="186" r="4"/>
  </svg>`;
  const el = holder.firstElementChild;
  const label = el.querySelector('text');
  const [left, right] = el.querySelectorAll('.tape');
  label.textContent = text;
  el.setAttribute('aria-label', text);
  const api = {
    el,
    label(next) {
      if (label.textContent !== next) label.textContent = next;
    },
    spin(on) {
      el.classList.toggle('spinning', on);
    },
    progress(p) {
      left.setAttribute('r', (16 + 18 * Math.sqrt(1 - p)).toFixed(1));
      right.setAttribute('r', (16 + 18 * Math.sqrt(p)).toFixed(1));
    },
  };
  api.progress(0.25);
  return api;
}

let toastTimer = 0;
export function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

let confettiRun = 0;
export function stopConfetti() {
  confettiRun++;
  const canvas = document.getElementById('fx');
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
}

export function confetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const run = ++confettiRun;
  const canvas = document.getElementById('fx');
  const c = canvas.getContext('2d');
  canvas.width = innerWidth;
  canvas.height = innerHeight;
  const colors = ['#8B5CF6', '#22B8FF', '#D946EF', '#FFC857', '#F5F0FF'];
  const bits = Array.from({ length: 140 }, () => ({
    x: Math.random() * canvas.width,
    y: -Math.random() * canvas.height * 0.6,
    vx: (Math.random() - 0.5) * 1.6,
    vy: 2 + Math.random() * 3,
    w: 5 + Math.random() * 6,
    a: Math.random() * Math.PI,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  const start = performance.now();
  const step = (now) => {
    if (run !== confettiRun) return;
    c.clearRect(0, 0, canvas.width, canvas.height);
    if (now - start > 3500) return;
    for (const b of bits) {
      b.x += b.vx;
      b.y += b.vy;
      b.a += 0.08;
      c.fillStyle = b.color;
      c.fillRect(b.x, b.y, b.w, b.w * 0.5 * Math.abs(Math.cos(b.a)) + 1);
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
