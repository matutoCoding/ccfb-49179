/** 气流仿真页：送风口分区开孔率、仿真运行控制、三维流线视图、收敛监测 */
import { appStore } from '../../app/appStore';
import { h, clear, fmt, sliderField } from '../../ui/dom';
import { createViewport } from '../../render/viewport';
import { setZoneOpenRatio } from '../../core/scenarioOps';
import { distributeVentFlow } from '../../core/thermalBalance';

export function renderAirflowPage(): HTMLElement {
  const sidebar = h('div', { class: 'sidebar' });
  const viewport = createViewport({ showParticles: true });
  let lastSig = '';

  function rebuild(): void {
    const s = appStore.scenario;
    const sig = `${s.ventZones.map((z) => `${z.id}:${z.openRatio}`).join('|')}:${s.cracs.map((c) => `${c.id}:${c.enabled}`).join('|')}:${s.room.coldAisleContained}`;
    if (sig === lastSig) return;
    lastSig = sig;
    clear(sidebar);

    // ---- 仿真控制 ----
    const sim = appStore.simState;
    const ctrlCard = h('div', { class: 'card' }, h('h3', { text: '仿真控制' }));
    const running = sim?.running ?? false;
    ctrlCard.append(h('div', { class: 'btn-row' },
      h('button', {
        class: 'btn',
        text: running ? '⏸ 暂停' : '▶ 运行',
        onclick: () => appStore.controller?.toggle(),
      }),
      h('button', {
        class: 'btn ghost',
        text: '单步 ×5',
        onclick: () => void appStore.controller?.stepOnce(5),
      }),
    ));
    ctrlCard.append(h('div', { class: 'stat-grid', style: 'margin-top:10px' },
      miniStat('求解模式', sim?.mode === 'webgpu' ? 'WebGPU' : 'CPU', sim?.mode === 'webgpu' ? 'ok' : 'warn'),
      miniStat('渲染帧率', `${sim?.fps ?? 0} fps`, (sim?.fps ?? 0) >= 30 ? 'ok' : 'warn'),
      miniStat('物理帧', String(sim?.frame ?? 0)),
      miniStat('仿真时间', `${fmt(sim?.simTime ?? 0)} s`),
    ));
    const drift = sim?.tempDrift ?? Infinity;
    ctrlCard.append(h('div', {
      class: `notice ${sim?.converged ? 'info' : 'warn'}`,
      style: 'margin-top:10px;margin-bottom:0',
      text: sim?.converged
        ? `✓ 流场已收敛（温度漂移 ${fmt(drift, 4)} ℃/s）`
        : `流场演化中… 温度漂移 ${Number.isFinite(drift) ? fmt(drift, 4) : '—'} ℃/s`,
    }));
    sidebar.append(ctrlCard);

    // ---- 送风分区 ----
    const totalCracQ = s.cracs.filter((c) => c.enabled).reduce((sum, c) => sum + c.airflowM3h, 0);
    const flows = distributeVentFlow(
      s.ventTiles,
      (zid) => s.ventZones.find((z) => z.id === zid)?.openRatio ?? 0.25,
      totalCracQ,
    );
    const zoneCard = h('div', { class: 'card' }, h('h3', { text: '地板送风口分区开孔率' }));
    zoneCard.append(h('p', {
      class: 'muted',
      text: `静压箱按开孔面积加权分配 ${fmt(totalCracQ, 0)} m³/h 总送风量，共 ${s.ventTiles.length} 块风口`,
    }));
    for (const zone of s.ventZones) {
      const tileCount = s.ventTiles.filter((t) => t.zoneId === zone.id).length;
      const zoneFlows = flows.filter((f) => f.tile.zoneId === zone.id);
      const avgVel = zoneFlows.length
        ? zoneFlows.reduce((a, f) => a + f.velocity, 0) / zoneFlows.length
        : 0;
      const zoneBlock = h('div');
      zoneBlock.append(h('div', { style: 'display:flex;justify-content:space-between' },
        h('strong', { style: 'font-size:13px', text: zone.name }),
        h('span', { class: 'muted', text: `${tileCount} 块 · ${fmt(avgVel, 2)} m/s` })));
      zoneBlock.append(sliderField('开孔率', zone.openRatio, 0.05, 0.95, 0.05, (v) => {
        const next = setZoneOpenRatio(appStore.scenario, zone.id, v);
        void appStore.updateScenario(next);
      }, (v) => `${Math.round(v * 100)}%`));
      zoneCard.append(zoneBlock);
    }
    sidebar.append(zoneCard);

    // ---- 通道封闭说明 ----
    sidebar.append(h('div', { class: 'card' },
      h('h3', { text: '气流组织' }),
      h('div', { class: 'field' },
        h('label', { text: '冷通道状态' }),
        h('span', {
          class: `badge ${s.room.coldAisleContained ? 'normal' : 'warning'}`,
          text: s.room.coldAisleContained ? '已封闭' : '未封闭',
        })),
      h('p', {
        class: 'muted',
        text: s.room.coldAisleContained
          ? '封闭冷通道可显著降低热风旁通与再循环，粒子流线应稳定沿冷通道上升进入机柜进风面。'
          : '未封闭时热空气易在机柜顶部跨通道回流，观察粒子流线是否出现漩涡与短路。',
      }),
    ));
  }

  rebuild();
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'airflow') rebuild();
  });
  void unsub;

  return h('div', { class: 'page' }, sidebar, h('div', { class: 'main-pane' }, viewport));
}

function miniStat(k: string, v: string, tone?: 'ok' | 'warn'): HTMLElement {
  return h('div', { class: 'stat' },
    h('div', { class: 'k', text: k }),
    h('div', { class: `v ${tone ?? ''}`, style: 'font-size:15px', text: v }));
}
