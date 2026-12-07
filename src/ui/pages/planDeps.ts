/** 方案页依赖中转（避免循环导入） */
import { scenarioStore } from '../../storage/scenarioStore';
export { cloneScenario } from '../../storage/scenarioStore';
export const scenarioStoreRef = scenarioStore;
