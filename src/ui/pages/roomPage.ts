/** 机房页：房间几何、空调参数、封闭通道设置 */
import { appStore } from '../../app/appStore';
import { h, numberField, clear, fmt } from '../../ui/dom';
import { createViewport } from '../../render/viewport';
import type { CracSpec } from '../../types';
import { uid } from '../../core/constants';

export function renderRoomPage(): HTMLElement {
  const sidebar = h('div', { class: 'sidebar' });
  const viewport = createViewport({ showParticles: false });

  function rebuild(): void {
    clear(sidebar);
    const s = appStore.scenario;

    // ---- 房间几何 ----
    const roomCard = h('div', { class: 'card' }, h('h3', { text: '机房几何' }));
    const dims: [string, keyof typeof s.room, number, number][] = [
      ['机房长度 (m)', 'length', 10, 200],
      ['机房宽度 (m)', 'width', 10, 200],
      ['板到板层高 (m)', 'height', 2.4, 6],
      ['架空地板高度 (m)', 'raisedFloorHeight', 0.3, 1.2],
      ['吊顶回风箱 (m)', 'ceilingPlenumHeight', 0, 1.5],
    ];
    for (const [label, key, min, max] of dims) {
      roomCard.append(numberField(label, s.room[key] as number, (v) => {
        const next = structuredClone(appStore.scenario);
        (next.room[key] as number) = Math.min(max, Math.max(min, v));
        void appStore.updateScenario(next);
      }, { min, max, step: 0.1 }));
    }
    roomCard.append(numberField('网格边长 (m)', s.room.cellSize, (v) => {
      const next = structuredClone(appStore.scenario);
      next.room.cellSize = Math.min(0.6, Math.max(0.4, v));
      void appStore.updateScenario(next);
    }, { min: 0.4, max: 0.6, step: 0.05 }));
    roomCard.append(
      h('label', { class: 'switch' },
        h('input', {
          type: 'checkbox',
          checked: s.room.coldAisleContained,
          onchange: (e: Event) => {
            const next = structuredClone(appStore.scenario);
            next.room.coldAisleContained = (e.target as HTMLInputElement).checked;
            void appStore.updateScenario(next);
          },
        }),
        h('span', { text: '冷通道封闭（抑制热气流旁通）' })),
    );
    roomCard.append(numberField('设计送风温度 (℃)', s.room.supplyTemp, (v) => {
      const next = structuredClone(appStore.scenario);
      next.room.supplyTemp = Math.min(24, Math.max(12, v));
      next.cracs.forEach((c) => { c.supplyTemp = next.room.supplyTemp; });
      void appStore.updateScenario(next);
    }, { min: 12, max: 24, step: 0.5 }));
    sidebar.append(roomCard);

    // ---- 空调 ----
    const cracCard = h('div', { class: 'card' },
      h('h3', { text: `精密空调（${s.cracs.length} 台）` }),
      h('p', { class: 'muted', text: '下送风、顶部回风；容量不足时送风温度被迫抬升' }),
    );
    s.cracs.forEach((crac, i) => {
      cracCard.append(renderCracEditor(crac, i));
    });
    cracCard.append(h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn ghost small',
        text: '+ 添加空调',
        onclick: () => {
          const next = structuredClone(appStore.scenario);
          next.cracs.push({
            id: uid('crac'),
            name: `CRAC-${next.cracs.length + 1}`,
            x: next.room.length / 2,
            y: 1.5,
            width: 1.2,
            depth: 1.8,
            height: 2.4,
            enabled: true,
            coolingCapacityKw: 100,
            airflowM3h: 20000,
            supplyTemp: next.room.supplyTemp,
          });
          void appStore.updateScenario(next);
        },
      }),
    ));
    sidebar.append(cracCard);

    // ---- 概览 ----
    const area = s.room.length * s.room.width;
    const totalKw = s.racks.reduce((sum, r) => sum + r.powerKw, 0);
    sidebar.append(h('div', { class: 'card' },
      h('h3', { text: '机房概览' }),
      h('div', { class: 'stat-grid' },
        stat('建筑面积', `${fmt(area)} m²`),
        stat('机柜数量', String(s.racks.length)),
        stat('IT 总负载', `${fmt(totalKw)} kW`),
        stat('风口数量', String(s.ventTiles.length)),
      ),
    ));
  }

  rebuild();
  // 外部数据变化时（如切换方案）重绘表单
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'room') rebuild();
  });
  (sidebar as unknown as { _unsub?: () => void })._unsub = unsub;

  return h('div', { class: 'page' }, sidebar, h('div', { class: 'main-pane' }, viewport));
}

function renderCracEditor(crac: CracSpec, index: number): HTMLElement {
  const patch = (p: Partial<CracSpec>) => {
    const next = structuredClone(appStore.scenario);
    Object.assign(next.cracs[index], p);
    void appStore.updateScenario(next);
  };
  return h('div', {
    class: 'card',
    style: `border-left: 3px solid ${crac.enabled ? 'var(--ok)' : 'var(--border)'}`,
  },
    h('div', { style: 'display:flex;justify-content:space-between;align-items:center' },
      h('strong', { text: crac.name }),
      h('label', { class: 'switch' },
        h('input', {
          type: 'checkbox',
          checked: crac.enabled,
          onchange: (e: Event) => patch({ enabled: (e.target as HTMLInputElement).checked }),
        }),
        h('span', { class: 'muted', text: '启用' })),
    ),
    numberField('额定制冷量 (kW)', crac.coolingCapacityKw, (v) => patch({ coolingCapacityKw: Math.max(1, v) }), { min: 1, max: 1000, step: 5 }),
    numberField('送风量 (m³/h)', crac.airflowM3h, (v) => patch({ airflowM3h: Math.max(100, v) }), { min: 100, max: 100000, step: 500 }),
    numberField('送风温度 (℃)', crac.supplyTemp, (v) => patch({ supplyTemp: Math.min(24, Math.max(12, v)) }), { min: 12, max: 24, step: 0.5 }),
    h('div', { class: 'two-col' },
      numberField('X 坐标 (m)', crac.x, (v) => patch({ x: v }), { step: 0.1 }),
      numberField('Y 坐标 (m)', crac.y, (v) => patch({ y: v }), { step: 0.1 })),
  );
}

function stat(k: string, v: string): HTMLElement {
  return h('div', { class: 'stat' }, h('div', { class: 'k', text: k }), h('div', { class: 'v', text: v }));
}
