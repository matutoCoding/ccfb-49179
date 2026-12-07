/** 仿真总览页：首屏大屏 3D 视图 + 实时运行仪表 + 热点 Top10 */
import { appStore } from '../../app/appStore';
import { h, clear, fmt, badge } from '../../ui/dom';
import { createViewport } from '../../render/viewport';
import { ALARM_THRESHOLD_C, WARNING_THRESHOLD_C } from '../../core/constants';
import { rankHotRacks } from '../../core/analysis';

export function renderSimPage(): HTMLElement {
  const viewport = createViewport({ showParticles: true });
  const dashboard = h('div', { style: 'display:flex;flex-direction:column;gap:12px;min-height:0;flex:1' });

  const statsBar = h('div', { class: 'stat-grid' });
  const topTable = h('div', { class: 'table-wrap', style: 'max-height:240px' });

  dashboard.append(statsBar, viewport, topTable);

  function refresh(): void {
    const sim = appStore.simState;
    const s = appStore.scenario;
    clear(statsBar);
    const result = sim?.result;
    const alarmN = result?.rackThermals.filter((r) => r.maxInletTemp >= ALARM_THRESHOLD_C).length ?? 0;
    const warnN = result?.rackThermals.filter(
      (r) => r.maxInletTemp >= WARNING_THRESHOLD_C && r.maxInletTemp < ALARM_THRESHOLD_C).length ?? 0;
    const maxTemp = result ? Math.max(...result.rackThermals.map((r) => r.maxInletTemp)) : s.room.supplyTemp;
    const net = result?.energy.netEnergyKw ?? 0;

    statsBar.append(
      gauge('求解模式', sim?.mode === 'webgpu' ? 'WebGPU' : 'CPU 降级', sim?.mode === 'webgpu' ? 'ok' : 'warn'),
      gauge('渲染帧率', `${sim?.fps ?? 0} fps`, (sim?.fps ?? 0) >= 30 ? 'ok' : 'warn'),
      gauge('IT 总负载', `${fmt(result?.energy.totalItLoadKw ?? 0)} kW`),
      gauge('制冷总量', `${fmt(result?.energy.totalCoolingKw ?? 0)} kW`, net > 5 ? 'alarm' : 'ok'),
      gauge('最高柜进风', `${fmt(maxTemp)}℃`, maxTemp >= ALARM_THRESHOLD_C ? 'alarm' : maxTemp >= WARNING_THRESHOLD_C ? 'warn' : 'ok'),
      gauge('报警/预警柜', `${alarmN} / ${warnN}`, alarmN ? 'alarm' : warnN ? 'warn' : 'ok'),
    );

    clear(topTable);
    if (!result) {
      topTable.append(h('p', { class: 'muted', style: 'padding:12px', text: '正在初始化求解器…' }));
      return;
    }
    const top = rankHotRacks(result.rackThermals).slice(0, 10);
    topTable.append(h('table', {},
      h('thead', {}, h('tr', {},
        h('th', { text: '排名' }), h('th', { text: '机柜' }),
        h('th', { text: '功率 kW' }), h('th', { text: '风量 m³/h' }),
        h('th', { text: '平均进温' }), h('th', { text: '峰值进温' }),
        h('th', { text: '排风温度' }), h('th', { text: '温升' }),
        h('th', { text: '再循环' }), h('th', { text: '状态' }))),
      h('tbody', {}, ...top.map((r, i) => {
        const level = r.maxInletTemp >= ALARM_THRESHOLD_C ? 'alarm'
          : r.maxInletTemp >= WARNING_THRESHOLD_C ? 'warning' : 'normal';
        return h('tr', {
          style: 'cursor:pointer',
          onclick: () => {
            appStore.selectRack(r.rackId);
            appStore.setPage('hotspot');
          },
        },
          h('td', { class: 'mono muted', text: `#${i + 1}` }),
          h('td', { text: r.name }),
          h('td', { text: fmt(r.powerKw) }),
          h('td', { text: fmt(r.airflowM3h, 0) }),
          h('td', { text: `${fmt(r.avgInletTemp)}℃` }),
          h('td', { class: level === 'alarm' ? 'temp-alarm' : level === 'warning' ? 'temp-warn' : 'temp-normal',
            text: `${fmt(r.maxInletTemp)}℃` }),
          h('td', { text: `${fmt(r.exhaustTemp)}℃` }),
          h('td', { text: `${fmt(r.deltaT)}℃` }),
          h('td', { text: `${Math.round(r.recircFraction * 100)}%` }),
          h('td', {}, badge(level, level === 'alarm' ? '报警' : level === 'warning' ? '预警' : '正常')));
      }))));
  }

  refresh();
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'sim') refresh();
  });
  void unsub;

  return h('div', { class: 'full-pane', style: 'padding:14px' }, dashboard);
}

function gauge(k: string, v: string, tone?: 'ok' | 'warn' | 'alarm'): HTMLElement {
  return h('div', { class: 'stat' },
    h('div', { class: 'k', text: k }),
    h('div', { class: `v ${tone ?? ''}`, style: 'font-size:18px', text: v }));
}
