/** 上架方案页：方案库（IndexedDB）、保存/克隆/删除/导入、热分析导出 */
import { appStore } from '../../app/appStore';
import { h, clear, fmt, badge } from '../../ui/dom';
import { cloneScenario, scenarioStoreRef } from './planDeps';
import {
  downloadText,
  exportResultCsv,
  exportScenarioJson,
  exportUTempCsv,
  importScenarioJson,
} from '../../core/scenarioOps';
import type { Scenario } from '../../types';

export function renderPlanPage(): HTMLElement {
  const sidebar = h('div', { class: 'sidebar' });
  const main = h('div', { class: 'main-pane' });

  async function refresh(): Promise<void> {
    clear(sidebar);
    clear(main);

    // ---- 侧栏：当前方案操作 ----
    const s = appStore.scenario;
    const curCard = h('div', { class: 'card' }, h('h3', { text: '当前方案' }));
    curCard.append(h('div', { style: 'margin-bottom:6px' },
      h('strong', { text: s.name })),
      h('div', { class: 'muted', style: 'margin-bottom:10px', text: s.note || '无备注' }),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn small', text: '💾 保存', onclick: () => void appStore.saveNow() }),
        h('button', {
          class: 'btn ghost small', text: '📋 克隆为新方案',
          onclick: async () => {
            const name = window.prompt('新方案名称', `${s.name}（副本）`);
            if (!name) return;
            const copy = cloneScenario(s, name);
            await scenarioStoreRef.put(copy);
            await appStore.loadScenario(copy);
          },
        })),
    );
    sidebar.append(curCard);

    // ---- 导出 ----
    const exportCard = h('div', { class: 'card' }, h('h3', { text: '导出与导入' }));
    const result = appStore.simState?.result;
    exportCard.append(h('div', { class: 'btn-row', style: 'flex-direction:column' },
      h('button', {
        class: 'btn ghost small', text: '⬇ 导出方案 JSON',
        onclick: () => downloadText(`${safeName(s.name)}.json`, exportScenarioJson(s)),
      }),
      h('button', {
        class: 'btn ghost small', text: '⬇ 导出机柜热分析 CSV',
        disabled: !result,
        onclick: () => result && downloadText(`${safeName(s.name)}_热分析.csv`, exportResultCsv(s, result), 'text/csv'),
      }),
      h('button', {
        class: 'btn ghost small', text: '⬇ 导出 U 位温度明细 CSV',
        disabled: !result,
        onclick: () => result && downloadText(`${safeName(s.name)}_U位温度.csv`, exportUTempCsv(s, result), 'text/csv'),
      }),
      h('button', {
        class: 'btn ghost small', text: '⬆ 导入方案 JSON',
        onclick: () => {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.json,application/json';
          input.onchange = () => {
            const file = input.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async () => {
              try {
                const imported = importScenarioJson(String(reader.result));
                await scenarioStoreRef.put(imported);
                await appStore.loadScenario(imported);
              } catch (err) {
                window.alert(`导入失败：${err instanceof Error ? err.message : String(err)}`);
              }
            };
            reader.readAsText(file);
          };
          input.click();
        },
      }),
    ));
    sidebar.append(exportCard);

    // ---- 主区：方案库表格 ----
    const all = await scenarioStoreRef.list();
    const libCard = h('div', { class: 'card' },
      h('h3', { text: `方案库（IndexedDB · ${all.length} 个方案）` }));
    if (all.length === 0) {
      libCard.append(h('p', { class: 'muted', text: '暂无保存的方案。' }));
    } else {
      const rows = all.map((row: Scenario) => {
        const isCurrent = row.id === s.id;
        const totalKw = row.racks.reduce((a, r) => a + r.powerKw, 0);
        return h('tr', { class: isCurrent ? 'selected' : '' },
          h('td', {},
            h('strong', { text: row.name }),
            row.parentId ? h('div', { class: 'meta muted', text: '派生方案' }) : null),
          h('td', { text: new Date(row.updatedAt).toLocaleString('zh-CN') }),
          h('td', { text: String(row.racks.length) }),
          h('td', { text: `${fmt(totalKw)} kW` }),
          h('td', { text: row.room.coldAisleContained ? '封闭' : '开放' }),
          h('td', {}, isCurrent ? badge('normal', '当前') : h('span', { class: 'muted', text: '—' })),
          h('td', {}, h('div', { class: 'btn-row' },
            h('button', {
              class: 'btn ghost small', text: '加载',
              disabled: isCurrent,
              onclick: () => void appStore.loadScenario(row),
            }),
            h('button', {
              class: 'btn danger small', text: '删除',
              disabled: isCurrent,
              onclick: async () => {
                if (!window.confirm(`确认删除方案「${row.name}」？`)) return;
                await scenarioStoreRef.remove(row.id);
                await refresh();
              },
            }))),
        );
      });
      libCard.append(h('div', { class: 'table-wrap' },
        h('table', {},
          h('thead', {}, h('tr', {},
            h('th', { text: '方案名称' }), h('th', { text: '更新时间' }),
            h('th', { text: '柜数' }), h('th', { text: 'IT 负载' }),
            h('th', { text: '冷通道' }), h('th', { text: '状态' }), h('th', { text: '操作' }))),
          h('tbody', {}, ...rows))));
    }
    main.append(libCard);

    // ---- 当前方案热分析摘要 ----
    if (result) {
      const alarmN = result.rackThermals.filter((r) => r.alarmCount > 0).length;
      main.append(h('div', { class: 'card' },
        h('h3', { text: '当前方案仿真摘要' }),
        h('div', { class: 'stat-grid' },
          stat('仿真时间', `${fmt(result.simTime)} s`),
          stat('收敛状态', result.converged ? '已收敛' : '演化中', result.converged ? 'ok' : 'warn'),
          stat('超温柜数', String(alarmN), alarmN ? 'alarm' : 'ok'),
          stat('IT/制冷', `${fmt(result.energy.totalItLoadKw)} / ${fmt(result.energy.totalCoolingKw)} kW`,
            result.energy.netEnergyKw > 5 ? 'alarm' : 'ok'),
        )));
    }
  }

  void refresh();
  const unsub = appStore.subscribe(() => {
    if (appStore.page === 'plan') void refresh();
  });
  void unsub;

  return h('div', { class: 'page' }, sidebar, main);
}

function stat(k: string, v: string, tone?: 'ok' | 'warn' | 'alarm'): HTMLElement {
  return h('div', { class: 'stat' },
    h('div', { class: 'k', text: k }),
    h('div', { class: `v ${tone ?? ''}`, style: 'font-size:16px', text: v }));
}

function safeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\s]+/g, '_');
}
