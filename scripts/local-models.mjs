import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(__dirname, '..');
const MODELS_CONFIG_FILE = path.join(SKILL_DIR, 'config', 'models.json');

/**
 * 读取技能配置中的可选模型列表（通用实现，不依赖任何特定客户端或本机私有配置）。
 * 在 config/models.json 的 availableModels 中填写模型 ID（字符串或 {id,name}）即可在页面中按板块选择模型；
 * 留空时页面仅提供“跟随当前会话模型（inherit）”。
 */
export function readLocalModels({ configFile = MODELS_CONFIG_FILE } = {}) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { raw = {}; }
  const list = Array.isArray(raw.availableModels) ? raw.availableModels : [];
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : String(item?.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = typeof item === 'object' && item ? String(item.name || id) : id;
    models.push({ id, name });
  }
  return {
    ok: models.length > 0,
    sourceFile: configFile,
    fetchedAt: new Date().toISOString(),
    currentModel: '',
    models,
    note: models.length
      ? `已从 config/models.json 读取可选模型 ${models.length} 个；未单独指定时跟随当前会话模型；页面中也可选择“自定义模型 ID…”手动输入`
      : '未配置可选模型列表：可在页面选择“自定义模型 ID…”手动输入，或在 config/models.json 的 availableModels 中填写模型 ID',
  };
}
