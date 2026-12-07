/** 机柜页：机柜列表、单柜功率/风量/盲板编辑、批量功率加压 */
import { appStore } from '../../app/appStore';
import { h, clear, fmt, numberField, sliderField, badge } from '../../ui/dom';
import { createViewport } from '../../render/viewport';
import { airflowFromPower, ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../../core/constants';
import { rackDeltaT } from '../../core/thermalBalance';
import type { RackSpec } from '../../types';

export function renderRacksPage(): HTMLElement {
  const sidebar = h('div', { class: 'sidebar' });
  const viewport = createViewport({ showParticles: false });
  let lastSig = '';

  function rebuild(): void {
    const s = appStore.scenario;
    const sig = `${s.racks.length}:${s.racks.map((r) =>
      `${r.id}|${r.powerKw}|${r.airflowM3h}|${r.blankingFraction}|${r.fillFraction}|${r.x}|${r.y}`).join('~')}`;
    if (sig === lastSig) return;
    lastSig = sig;
    clear(sidebar);

    const totalKw = s.racks.reduce((sum, r) => sum + r.powerKw, 0);
    const totalQ = s.racks.reduce((sum, r) => sum + (r.airflowM3h ?? 0), 0);
    sidebar.append(h('div', { class: 'card' },
      h('h3', { text: '机柜群概览' }),
      h('div', { class: 'stat-grid' },
        stat('机柜数', String(s.racks.length)),
        stat('总功率', `${fmt(totalKw)} kW`),
        stat('总风量', `${fmt(totalQ, 0)} m³/h`),
        stat('单柜均值', `${fmt(totalKw / Math.max(1, s.racks.length))} kW`),
      ),
    ));

    // 批量加压（功率加大场景的核心入口）
    const bulkCard = h('div', { class: 'card' }, h('h3', { text: '批量功率加压' }));
    bulkCard.append(h('p', {
      class: 'muted',
      text: '按比例提升全部机柜功率，风量自动按目标温升匹配，用于观察回风温升变化',
    }));
    bulkCard.append(h('div', { class: 'btn-row' },
      ...[1.0, 1.25, 1.5, 2.0].map((factor) =>
        h('button', {
          class: 'btn ghost small',
          text: factor === 1 ? '重置 1×' : `${factor}× 加压`,
          onclick: () => {
            const next = structuredClone(appStore.scenario) as import('../../types').Scenario;
            applyPowerFactor(next, factor);
            void appStore.updateScenario(next);
          },
        })),
    ));
    sidebar.append(bulkCard);

    // 选中机柜编辑
    const selected = s.racks.find((r) => r.id === appStore.selectedRackId);
    if (selected) {
      sidebar.append(renderRackEditor(selected, s.racks.indexOf(selected)));
    } else {
      sidebar.append(h('div', { class: 'notice info' },
        '在右侧 3D 视图下方列表点击机柜，或直接展开下方列表选择，即可编辑单柜参数。'));
    }

    // 机柜列表（精简行，点击选中）
    const listCard = h('div', { class: 'card' }, h('h3', { text: '机柜列表' }));
    const sim = appStore.simState;
    const tempOf = (id: string) => {
      const rt = sim?.result?.rackThermals.find((r) => r.rackId === id);
      return rt?.maxInletTemp;
    };
    const rows = s.racks.map((r) => {
      const temp = tempOf(r.id);
      const level = temp === undefined ? 'normal'
        : temp >= ALARM_THRESHOLD_C ? 'alarm'
        : temp >= WARNING_THRESHOLD_C ? 'warning' : 'normal';
      return h('div', {
        class: `list-item ${r.id === appStore.selectedRackId ? 'selected' : ''}`,
        onclick: () => appStore.selectRack(r.id),
      },
        h('div', {},
          h('div', { text: r.name }),
          h('div', { class: 'meta', text: `${fmt(r.powerKw)} kW · ${fmt(r.airflowM3h ?? 0, 0)} m³/h` })),
        temp === undefined
          ? h('span', { class: 'muted', text: '—' })
          : badge(level, `${fmt(temp)}℃`),
      );
    });
    listCard.append(h('div', { style: 'max-height:340px;overflow:auto' }, ...rows));
    sidebar.append(listCard);
  }

  rebuild();
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'racks') rebuild();
  });
  void unsub;

  return h('div', { class: 'page' }, sidebar, h('div', { class: 'main-pane' }, viewport));
}

function renderRackEditor(rack: RackSpec, index: number): HTMLElement {
  const patch = (p: Partial<RackSpec>) => {
    const next = structuredClone(appStore.scenario);
    Object.assign(next.racks[index], p);
    void appStore.updateScenario(next);
  };
  const card = h('div', { class: 'card' },
    h('h3', { text: `编辑 ${rack.name}` }),
    numberField('IT 负载 (kW)', rack.powerKw, (v) => {
      const power = Math.max(0, v);
      patch({
        powerKw: power,
        airflowM3h: Math.round(airflowFromPower(power, rack.targetDeltaT)),
      });
    }, { min: 0, max: 60, step: 0.5 }),
    numberField('风量 (m³/h)', rack.airflowM3h ?? 0, (v) => patch({ airflowM3h: Math.max(0, v) }), {
      min: 0, max: 20000, step: 50,
    }),
    numberField('目标温升 (℃)', rack.targetDeltaT, (v) => {
      const dT = Math.min(25, Math.max(5, v));
      patch({
        targetDeltaT: dT,
        airflowM3h: Math.round(airflowFromPower(rack.powerKw, dT)),
      });
    }, { min: 5, max: 25, step: 1 }),
  );

  card.append(sliderField('盲板覆盖率', rack.blankingFraction, 0, 1, 0.05,
    (v) => patch({ blankingFraction: v }),
    (v) => `${Math.round(v * 100)}%`));
  card.append(sliderField('U 位上架率', rack.fillFraction, 0.1, 1, 0.05,
    (v) => patch({ fillFraction: v }),
    (v) => `${Math.round(v * 100)}%`));

  const dT = rackDeltaT(rack);
  card.append(h('div', { class: 'notice info' },
    `能量守恒校核：${fmt(rack.powerKw)} kW + ${fmt(rack.airflowM3h ?? 0, 0)} m³/h `
    + `→ 排风温升 ${fmt(dT)}℃（P = ρ·cp·Q·ΔT）`));

  card.append(h('div', { class: 'two-col' },
    numberField('X 坐标 (m)', rack.x, (v) => patch({ x: v }), { step: 0.1 }),
    numberField('Y 坐标 (m)', rack.y, (v) => patch({ y: v }), { step: 0.1 })));

  const dirs = ['进风 -Y（南）', '进风 +X（东）', '进风 +Y（北）', '进风 -X（西）'];
  card.append(h('div', { class: 'field' },
    h('label', { text: '进风朝向' }),
    h('select', {
      onchange: (e: Event) => patch({
        orientation: Number((e.target as HTMLSelectElement).value) as RackSpec['orientation'],
      }),
    }, ...dirs.map((d, i) =>
      h('option', { value: i, text: d, selected: i === rack.orientation })))));

  return card;
}

/** 基准功率按机柜 id 记录（不写入方案，避免污染序列化数据） */
const basePowerById = new Map<string, number>();

function applyPowerFactor(scn: import('../../types').Scenario, factor: number): void {
  for (const r of scn.racks) {
    if (!basePowerById.has(r.id)) basePowerById.set(r.id, r.powerKw);
    const base = basePowerById.get(r.id)!;
    r.powerKw = Math.round(base * factor * 10) / 10;
    r.airflowM3h = Math.round(airflowFromPower(r.powerKw, r.targetDeltaT));
  }
}

function stat(k: string, v: string): HTMLElement {
  return h('div', { class: 'stat' }, h('div', { class: 'k', text: k }), h('div', { class: 'v', text: v }));
}
