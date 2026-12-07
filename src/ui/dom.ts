/** 共享 DOM 构造工具 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number | boolean | EventListener | undefined> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k === 'value') {
      (el as HTMLInputElement).value = String(v);
    } else {
      el.setAttribute(k, String(v));
    }
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el: HTMLElement): void {
  el.replaceChildren();
}

export function numberField(
  label: string,
  value: number,
  onChange: (v: number) => void,
  opts: { min?: number; max?: number; step?: number; suffix?: string } = {},
): HTMLElement {
  const input = h('input', {
    type: 'number',
    value: roundDisplay(value),
    min: opts.min,
    max: opts.max,
    step: opts.step ?? 0.1,
    onchange: () => {
      const v = parseFloat(input.value);
      if (!Number.isNaN(v)) onChange(v);
    },
  });
  return h('div', { class: 'field' }, h('label', { text: label }), input);
}

export function sliderField(
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onChange: (v: number) => void,
  fmt: (v: number) => string = (v) => v.toFixed(2),
): HTMLElement {
  const valueEl = h('span', { class: 'range-value', text: fmt(value) });
  const input = h('input', {
    type: 'range',
    min, max, step, value,
    oninput: () => {
      const v = parseFloat(input.value);
      valueEl.textContent = fmt(v);
      onChange(v);
    },
  });
  return h('div', { class: 'card' },
    h('div', { class: 'field' }, h('label', { text: label }), valueEl),
    input,
  );
}

export function selectField(
  label: string,
  options: { value: string; text: string }[],
  value: string,
  onChange: (v: string) => void,
): HTMLElement {
  const select = h('select', {
    onchange: () => onChange(select.value),
  }, ...options.map((o) => h('option', { value: o.value, text: o.text, selected: o.value === value })));
  return h('div', { class: 'field' }, h('label', { text: label }), select);
}

export function badge(level: 'normal' | 'warning' | 'alarm', text: string): HTMLElement {
  return h('span', { class: `badge ${level}`, text });
}

export function tempClass(temp: number, warnAt: number, alarmAt: number): string {
  if (temp >= alarmAt) return 'temp-alarm';
  if (temp >= warnAt) return 'temp-warn';
  return 'temp-normal';
}

export function tempColorCss(temp: number, min: number, max: number): string {
  const x = Math.min(1, Math.max(0, (temp - min) / Math.max(0.01, max - min)));
  // 蓝→青→绿→黄→红
  const stops: [number, number, number][] = [
    [31, 89, 242], [26, 212, 217], [64, 204, 77], [242, 204, 38], [230, 41, 31],
  ];
  const f = x * 4;
  const i = Math.min(3, Math.floor(f));
  const t = f - i;
  const a = stops[i];
  const b = stops[i + 1];
  const r = Math.round(a[0] + (b[0] - a[0]) * t);
  const g = Math.round(a[1] + (b[1] - a[1]) * t);
  const bl = Math.round(a[2] + (b[2] - a[2]) * t);
  return `rgb(${r},${g},${bl})`;
}

function roundDisplay(v: number): string {
  return Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
}

export function fmt(n: number, digits = 1): string {
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
