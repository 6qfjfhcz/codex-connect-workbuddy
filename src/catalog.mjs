/**
 * 模型目录生成器。
 *
 * Codex 的模型选择器不读 provider 的 /v1/models，它读 config.toml 里
 * `model_catalog_json` 指向的那份文件。所以想让倍率、上下文窗口、图片能力
 * 出现在选择器里，只能生成这份目录。
 *
 * 目录条目的字段很多（Codex 内部按它决定上下文预算、推理档位、工具形态），
 * 因此这里不在代码里硬写一份，而是拿现成目录里的条目当模板克隆，
 * 只覆盖 slug / 显示名 / 描述 / 窗口 / 模态这些真正与模型相关的字段。
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadCredentials } from './creds.mjs';
import { CLIENT_VERSION } from './upstream.mjs';

const CONFIG_URL = process.env.WORKBUDDY_CONFIG_URL ?? 'https://copilot.tencent.com/v3/config';

function defaultCodexHome() {
  return process.env.CODEX_HOME ?? path.join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.codex');
}

export function catalogPath() {
  return path.join(defaultCodexHome(), 'ccb-model-catalog.json');
}

/** 拉上游配置。带上客户端身份头，否则拿到的是 CLI 通道的精简版。 */
export async function fetchConfig(credential) {
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} WorkBuddy/${CLIENT_VERSION} CLI/${CLIENT_VERSION}`,
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': CLIENT_VERSION,
    'X-Product': 'SaaS',
    'X-No-Enterprise-Id': '1',
    Accept: 'application/json',
    Authorization: `Bearer ${credential.accessToken}`,
  };
  if (credential.uid) headers['X-User-Id'] = credential.uid;
  if (credential.domain) headers['X-Domain'] = credential.domain;

  const res = await fetch(CONFIG_URL, { headers });
  if (!res.ok) {
    throw new Error(`读模型目录失败：HTTP ${res.status}`);
  }
  const body = await res.json();
  if (!body?.data?.models) {
    throw new Error('模型目录结构不符（没有 data.models）');
  }
  return body.data;
}

/** 读一份已有目录当模板；没有就返回一个够用的最小骨架。 */
export async function loadTemplate(existingPath = path.join(defaultCodexHome(), 'cc-switch-model-catalog.json')) {
  if (existsSync(existingPath)) {
    try {
      const parsed = JSON.parse(await readFile(existingPath, 'utf8'));
      const first = parsed?.models?.[0];
      if (first) return structuredClone(first);
    } catch {
      /* 落到下面的骨架 */
    }
  }
  return {
    slug: 'placeholder',
    display_name: 'placeholder',
    description: '',
    default_reasoning_level: 'high',
    supported_reasoning_levels: [
      { effort: 'low', description: 'Fast responses with lighter reasoning' },
      { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
    ],
    shell_type: 'unified_exec',
    visibility: 'list',
    supported_in_api: true,
    priority: 1,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    upgrade: null,
    context_window: 128000,
    max_context_window: 128000,
    auto_compact_token_limit: 100000,
    effective_context_window_percent: 95,
    input_modalities: ['text'],
    supports_search_tool: false,
    supports_parallel_tool_calls: true,
    supports_reasoning_summaries: false,
    supports_image_detail_original: false,
    use_responses_lite: false,
    truncation_policy: { mode: 'tokens', limit: 10000 },
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text',
    experimental_supported_tools: [],
    model_messages: null,
    base_instructions: null,
  };
}

/**
 * 厂家标签。选择器只有一行文字，所以把厂家放在模型名前，用「·」隔开：
 *   DeepSeek · V4.1 Flash x0.11
 *   混元 · Hy4 Preview [ctrl] x0.29
 * 同名模型（上游有三个 hy4-preview 变体）再用 slug 尾段区分。
 */
const VENDOR_RULES = [
  { test: /^deepseek/i, label: 'DeepSeek', strip: /^deepseek[\s_-]*/i },
  { test: /^(hunyuan|hy4)/i, label: '混元', strip: /^hunyuan[\s_-]*/i },
  { test: /^glm/i, label: '智谱', strip: null },
  { test: /^kimi/i, label: '月之暗面', strip: null },
  { test: /^minimax/i, label: 'MiniMax', strip: /^minimax[\s_-]*/i },
  { test: /^step/i, label: '阶跃星辰', strip: null },
  { test: /^(mimo|xiaomi)/i, label: '小米', strip: /^xiaomi[\s_-]*/i },
  { test: /^kling/i, label: '可灵', strip: /^kling[\s_-]*/i },
  { test: /^(claude|default-1\.)/i, label: 'Anthropic', strip: null },
  { test: /^(auto|fast-model|balanced-model|deep-model|quick-answer|completion|codewise|wb-lite)/i, label: 'WorkBuddy', strip: null },
];

/** 块内顺序：先 WorkBuddy 档位，再 DeepSeek、混元、智谱…，补全类模型排最后。 */
const VENDOR_ORDER = ['DeepSeek', '混元', '智谱', '月之暗面', 'MiniMax', '阶跃星辰', '小米', '可灵', 'Anthropic'];
const TIER_IDS = new Set(['fast-model', 'balanced-model', 'deep-model', 'quick-answer']);
const INTERNAL_RE = /^(completion-gf|codewise-|wb-lite)/i;

function vendorRank(label) {
  const index = VENDOR_ORDER.indexOf(label);
  return index === -1 ? VENDOR_ORDER.length : index;
}

function itemRank(item) {
  if (TIER_IDS.has(item.model.id)) return 0;
  if (INTERNAL_RE.test(item.model.id)) return 90;
  return 1 + vendorRank(item.label);
}

export function vendorLabel(id, name = '') {
  for (const rule of VENDOR_RULES) {
    if (rule.test.test(id) || rule.test.test(name)) {
      let base = String(name || id).trim();
      if (rule.strip) base = base.replace(rule.strip, '');
      base = base.replace(/^[\s·-]+/u, '').trim();
      return { label: rule.label, base: base || name || id };
    }
  }
  return { label: '', base: String(name || id).trim() };
}

/** 同名时从 slug 里取一个有意义的尾段，例如 hy4-preview-ctrl → ctrl。 */
function variantTag(id) {
  const parts = String(id).split(/[-_]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : '';
}

/** 上游名字大小写很随意：r1 / v3 / 3b / flash。统一成能读的样子。 */
export function prettyModelName(name) {
  return String(name)
    .replace(/\b([a-z])(?=\d)/g, (c) => c.toUpperCase())
    .replace(/(\d)b\b/g, '$1B')
    .replace(/(^|[\s-])([a-z])/g, (_m, p, c) => p + c.toUpperCase());
}

/** 上游模型 → Codex 目录条目。 */
export function toCatalogEntry(model, template, priority, displayName) {
  const entry = structuredClone(template);

  entry.slug = model.id;
  // 倍率就挂在显示名后面，这是选择器里唯一能塞进信息的地方。
  entry.display_name =
    displayName ?? (model.credits ? `${model.name} ${model.credits}` : model.name);
  entry.description = model.descriptionZh ?? model.descriptionEn ?? '';
  entry.priority = priority;

  const ctx = model.contextWindow;
  const defaultLen = ctx?.defaultLength ?? model.maxInputTokens ?? 128000;
  const supported = Array.isArray(ctx?.supportedLengths) ? ctx.supportedLengths : [];
  const maxLen = Math.max(defaultLen, ...supported, model.maxAllowedSize ?? 0);

  entry.context_window = defaultLen;
  entry.max_context_window = maxLen;
  entry.auto_compact_token_limit = Math.floor(defaultLen * 0.9);
  entry.effective_context_window_percent = 95;

  entry.input_modalities = model.supportsImages ? ['text', 'image'] : ['text'];

  // 补全类模型（codewise / completion / wb-lite）不能当聊天模型用，
  // 上游标了 disabled 的也一样，别让它们占选择器。
  if (model.disabled === true || INTERNAL_RE.test(model.id)) {
    entry.visibility = 'hide';
  }

  if (model.supportsReasoning === false) {
    entry.supported_reasoning_levels = [];
    entry.default_reasoning_level = null;
  } else if (model.onlyReasoning === true) {
    entry.supported_reasoning_levels = [
      { effort: 'high', description: 'Greater reasoning depth for complex problems' },
      { effort: 'max', description: 'Maximum reasoning depth for the hardest problems' },
    ];
    entry.default_reasoning_level = model.reasoning?.effort ?? 'high';
  }

  entry.slug_aliases = undefined;
  entry.model_messages = template.model_messages ?? null;
  entry.base_instructions = template.base_instructions ?? null;

  return entry;
}

/**
 * 找出当前 config.toml 正在用的目录文件，好在切换时把它里面的条目带过来。
 * 别人的模型（比如 DeepSeek）不该因为这一次切换而消失。
 */
export async function currentCatalogPath() {
  const cfg = path.join(defaultCodexHome(), 'config.toml');
  try {
    const text = await readFile(cfg, 'utf8');
    const m = text.match(/^\s*model_catalog_json\s*=\s*['"]([^'"]+)['"]/mu);
    if (m) return m[1];
  } catch {
    /* 没有 config.toml 就走默认 */
  }
  return path.join(defaultCodexHome(), 'cc-switch-model-catalog.json');
}

/**
 * 生成整份目录。
 * 保留原目录里不属于 WorkBuddy 的条目（比如用户另一个 provider 的模型），
 * 否则改一次目录会把别人的配置顶掉。
 */
export async function buildCatalog({ keepExisting = true, templatePath } = {}) {
  const credential = await loadCredentials();
  const config = await fetchConfig(credential);
  const template = await loadTemplate(templatePath);

  const items = [];
  for (const m of config.models) {
    if (typeof m?.id !== 'string' || m.id === '') continue;

    const { label, base } = vendorLabel(m.id, m.name);
    let modelName = prettyModelName(base);
    // 英文厂家用连字符（DeepSeek-V4.1-Flash），中文厂家和 WorkBuddy 用空格。
    if (label && /^[\x20-\x7e]+$/u.test(label) && label !== 'WorkBuddy') {
      modelName = modelName.replace(/\s+/g, '-');
    }
    const joiner = label && /^[\x20-\x7e]+$/u.test(label) && label !== 'WorkBuddy' ? '-' : ' ';
    items.push({
      model: m,
      label,
      base: label ? `${label}${joiner}${modelName}` : modelName,
      credits: m.credits ?? '',
      order: items.length,
    });
  }

  // 先按「含倍率的完整名字」统计重名：倍率不同（Hy4 flash x0.00 / x0.03）
  // 本身就能区分；真正的重名是三个 hy4-preview，倍率一样、名字一样。
  const fullNames = items.map((it) => (it.credits ? `${it.base} ${it.credits}` : it.base));
  const nameCount = new Map();
  for (const n of fullNames) nameCount.set(n, (nameCount.get(n) ?? 0) + 1);

  const decorated = items.map((it, index) => {
    let display = it.base;
    if (nameCount.get(fullNames[index]) > 1) {
      const tag = variantTag(it.model.id) || String(index + 1);
      display = `${it.base} [${tag}]`;
    }
    return { it, display };
  });

  // Auto 永远是第一行；其余 WorkBuddy 模型按厂家聚成连续块，
  // 让 DeepSeek 的排一起、混元的排一起，和参考图的「一堆一堆」一致。
  decorated.sort((a, b) => {
    const aAuto = /^auto$/i.test(a.it.model.id);
    const bAuto = /^auto$/i.test(b.it.model.id);
    if (aAuto !== bAuto) return aAuto ? -1 : 1;
    const rank = itemRank(a.it) - itemRank(b.it);
    return rank !== 0 ? rank : a.it.order - b.it.order;
  });

  const upstreamIds = new Set(config.models.map((m) => m.id));
  const carried = [];

  if (keepExisting) {
    // 三个来源：自研目录上一版、config.toml 当前指向的那份、cc-switch 的模板。
    // 不 break —— 第一次生成时自研目录里全是上游模型，别处的条目还得从原目录取。
    const sources = [
      catalogPath(),
      await currentCatalogPath(),
      path.join(defaultCodexHome(), 'cc-switch-model-catalog.json'),
    ];
    for (const src of sources) {
      if (!existsSync(src)) continue;
      try {
        const previous = JSON.parse(await readFile(src, 'utf8'));
        for (const e of previous.models ?? []) {
          if (!e?.slug || upstreamIds.has(e.slug)) continue;
          if (carried.some((c) => c.slug === e.slug)) continue;
          // 直连账号的 DeepSeek 显示名和 WorkBuddy 组保持同一种写法，
          // 两组的区别只靠「· 扣积分」后缀，避免名字本身就不一致。
          const displayName =
            String(e.display_name ?? e.slug)
              .replace(
                /^DeepSeek[-\s]+(.+)$/i,
                (_m, rest) => `DeepSeek-${rest.replace(/\s+/g, '-')}`,
              ) + '（直连）';
          carried.push({ ...e, display_name: displayName });
        }
      } catch {
        /* 坏文件跳过 */
      }
    }
  }

  // WorkBuddy 的条目统一带「· 扣积分」，直连账号的条目不带 —— 这是 Codex
  // 扁平选择器里唯一能表达「来自哪个账号」的位置。Auto 是默认路由，不加后缀。
  const models = decorated.map(({ it, display }) => {
    const isAuto = /^auto$/i.test(it.model.id);
    const suffix = it.credits ? ` · 扣积分 ${it.credits}` : ' · 扣积分';
    const displayName = isAuto ? 'Auto' : `${display}${suffix}`;
    return toCatalogEntry(it.model, template, 0, displayName);
  });

  // 排序：Auto → 直连账号 → 其余 WorkBuddy。
  let priority = 1;
  if (models[0]?.slug === 'auto') models[0].priority = priority++;
  for (const e of carried) e.priority = priority++;
  for (const e of models) {
    if (e.priority === 0) e.priority = priority++;
  }

  const merged = [...models.map((m) => ({ ...m, __ccb: true })), ...carried]
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

  return { catalog: { models: merged }, models, carriedCount: carried.length, upstreamCount: config.models.length };
}

export async function writeCatalog(catalog, target = catalogPath()) {
  await writeFile(target, JSON.stringify(catalog, null, 2), 'utf8');
  return target;
}

/** 把 config.toml 的 model_catalog_json 指向 target，并留一份当天备份。 */
export async function patchConfigCatalogPath(target = catalogPath()) {
  const cfgPath = path.join(defaultCodexHome(), 'config.toml');
  const original = await readFile(cfgPath, 'utf8');
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const backup = `${cfgPath}.bak-${stamp}`;
  await writeFile(backup, original, 'utf8');

  const line = `model_catalog_json = '${target}'`;
  const updated = /^\s*model_catalog_json\s*=.*$/mu.test(original)
    ? original.replace(/^\s*model_catalog_json\s*=.*$/mu, line)
    : `${line}\n${original}`;
  await writeFile(cfgPath, updated, 'utf8');
  return { configPath: cfgPath, backup };
}

// CLI: node src/catalog.mjs [--write]
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

const isDirectRun =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

if (isDirectRun) {
  const shouldWrite = process.argv.includes('--write');
  const shouldApply = process.argv.includes('--apply');
  const target = catalogPath();
  const { catalog, models, carriedCount, upstreamCount } = await buildCatalog();
  console.log(`上游模型 ${upstreamCount} 个，生成条目 ${models.length} 个，沿用其它 provider 条目 ${carriedCount} 个`);
  for (const m of models.slice(0, 12)) {
    console.log(`  ${m.slug.padEnd(22)} ${m.display_name}`);
  }
  if (shouldWrite || shouldApply) {
    await writeCatalog(catalog, target);
    console.log(`\n已写入 ${target}`);
  }
  if (shouldApply) {
    const { backup } = await patchConfigCatalogPath(target);
    console.log(`已把 config.toml 的 model_catalog_json 指过去（备份：${backup}）`);
  } else if (!shouldWrite) {
    console.log('\n加 --write 落盘，加 --apply 顺带改 config.toml');
  }
}
