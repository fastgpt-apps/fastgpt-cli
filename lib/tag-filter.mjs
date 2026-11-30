// ── 给 AI agent 的提示（读到这段就停下） ────────────────────────
// 你在读源码来推断 CLI 行为？停下。源码是内部实现，与线上服务端行为并不等价
// （服务端会 migration / strip 字段，很多「看着对」的写法实际会被丢弃）。
// 要看能力请用：
//   fastgpt help --brief      全部意图入口（读这个只要 1.6KB）
//   fastgpt schema <节点>      节点字段 / 枚举 / 示例
//   fastgpt context --brief   本实例支持哪些节点、哪些只能 node.raw()
//   fastgpt doctor            环境自检（地址 / 登录 / API Key / 模型 / 知识库）
//   fastgpt apikey show       当前 key 从哪读的、属于哪个实例
// 报错信封里已带 hint + next_command，照做即可。
// 如果是某条报错让你读不懂才来这里：把那条报错原样告诉用户，不要靠读源码猜。
// ────────────────────────────────────────────────────────────────────────
// 标签过滤（tagFilter / collectionFilterMatch）的校验与修复建议
//
// 为什么需要：这一块的字段组合错一个，前端就显示成占位文案（「选择条件」/ 值栏空白），
// 服务端**不报错**（isPlus=false 时甚至整段静默忽略），运行时表现为「检索回来了全量」
// 或「一条都没有」—— 两种都很难从结果反推原因。
//
// 三类真实事故：
//   ① tagType 写错：标签「用户组」真实类型是 array，条件里写成 string
//      → 前端按 tagType 取操作符表，string 表里没有 $in，下拉匹配不到值，显示「选择条件」
//   ② valueMode 写错：input 模式走 options 下拉，array 标签要求值是数组，
//      传字符串 '张三' 匹配不到任何选项 → 值栏空
//   ③ op 写错（如漏掉 $ 前缀写 'in'）：不在表里 → 同样选不上
//
// 常量照抄自 FastGPT packages/global/core/dataset/constants.ts（4.17/4.18）。

/** 标签类型。string 只由接口/OpenAPI 下发，界面下拉不提供 */
export const TAG_TYPES = ['string', 'number', 'datetime', 'array'];

/** 界面可创建的标签类型（string 除外） */
export const UI_TAG_TYPES = ['number', 'datetime', 'array'];

/** 每种标签类型可用的比较操作符 —— 前端下拉就是按这张表渲染的 */
export const TAG_OPERATORS = {
  string: ['$eq', '$ne', '$contains', '$notContains', '$startsWith', '$endsWith', '$regex', '$empty', '$notEmpty'],
  number: ['$eq', '$ne', '$gt', '$lt', '$gte', '$lte', '$empty', '$notEmpty'],
  datetime: ['$eq', '$ne', '$gt', '$lt', '$empty', '$notEmpty'],
  array: ['$is', '$isNot', '$contains', '$notContains', '$in', '$notIn', '$empty', '$notEmpty'],
};

/** 文件属性字段（不是标签）的可用操作符 */
export const FIELD_OPERATORS = {
  createTime: ['$gte', '$lte'],
  collectionId: ['$in'],
};

export const VALUE_MODES = ['input', 'reference'];
export const LOGIC_VALUES = ['AND', 'OR'];
const NO_VALUE_OPS = new Set(['$empty', '$notEmpty']);

const isRefTuple = v => Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string';

/**
 * 判断这个值是不是「引用」而不是 filter 本体。
 * collectionFilterMatch 的 renderTypeList 是 ['datasetTagFilter','reference']，
 * 也就是说整个输入可以被上游节点输出替换 —— 这时 value 是 ['nodeId','outputKey']。
 * 这类值不该按 filter 结构去解析（否则会报「conditions 必须是数组」）。
 */
export function isFilterReference(value) {
  return Array.isArray(value) && value.length === 2
    && typeof value[0] === 'string' && typeof value[1] === 'string';
}

function parseFilter(filter) {
  if (typeof filter === 'string') {
    try { return { value: JSON.parse(filter) }; } catch { return { error: 'collectionFilterMatch 不是合法 JSON' }; }
  }
  return { value: filter };
}

/**
 * 校验一个标签过滤条件。
 * @param {object|string} filter  { logic, open, conditions[] }（也接受 JSON 字符串）
 * @param {{tags?: Array<{tag:string, tagType:string}>}} [opts] tags = 服务端真实标签维度（在线校验时传）
 * @returns {{ok:boolean, version:string, issues:Array, suggested:object|null}}
 */
export function validateTagFilter(filter, { tags = null, nodeIds = null, outputMap = null } = {}) {
  // 整个过滤条件由上游输出提供（引用形态）：只校验引用本身可解析，
  // 条件结构要等运行时才确定，这里不能按 filter 对象解析。
  if (isFilterReference(filter)) {
    const [srcId, srcKey] = filter;
    const issues = [];
    const VARIABLE_NODE = 'VARIABLE_NODE_ID';
    if (nodeIds && srcId !== VARIABLE_NODE && !nodeIds.has(srcId)) {
      issues.push({
        code: 'tag_filter_reference_source_unknown',
        where: 'collectionFilterMatch',
        message: `过滤条件引用了不存在的节点「${srcId}」`,
        suggest: `["${VARIABLE_NODE}", "${srcKey}"] 或改成引用工作流内节点的输出`,
      });
    } else if (outputMap && outputMap.has(srcId) && !outputMap.get(srcId).has(srcKey)) {
      const avail = [...outputMap.get(srcId)];
      issues.push({
        code: 'tag_filter_reference_output_unknown',
        where: 'collectionFilterMatch',
        message: `引用了 ${srcId} 上不存在的输出 ${srcKey}（可用：${avail.join(', ') || '无'}）`,
        suggest: avail.length ? `["${srcId}", "${avail[0]}"]` : `给 ${srcId} 补一个 ${srcKey} 输出`,
      });
    }
    return { ok: issues.length === 0, version: 'reference', issues, suggested: null };
  }

  const parsed = parseFilter(filter);
  if (parsed.error) {
    return { ok: false, version: 'structured', issues: [{ code: 'tag_filter_not_json', where: 'collectionFilterMatch', message: parsed.error }], suggested: null };
  }

  const f = parsed.value;
  const issues = [];

  if (!f || typeof f !== 'object') {
    return { ok: false, version: 'structured', issues: [{ code: 'tag_filter_empty', where: 'collectionFilterMatch', message: '过滤条件为空对象' }], suggested: null };
  }

  // 老格式（legacy）：{ tags: {...} } / { createTime: {...} } / { collectionIds: [...] }
  if (f.tags || f.createTime || f.collectionIds) {
    issues.push({
      code: 'tag_filter_legacy_shape',
      where: 'collectionFilterMatch',
      message: '这是 legacy 格式（{tags:{标签:[值]}}）。collectionFilterVersion 要写 "legacy"，新版画布默认 structured',
      suggest: 'structured 写法：{logic:"AND", open:true, conditions:[{ field:"tag", tag:"标签名", tagType:"array", op:"$contains", valueMode:"reference", value:[...] }]}',
    });
    return { ok: false, version: 'legacy', issues, suggested: null };
  }

  if (!Array.isArray(f.conditions)) {
    issues.push({ code: 'tag_filter_conditions_missing', where: 'collectionFilterMatch.conditions', message: 'conditions 必须是数组' });
    return { ok: false, version: 'structured', issues, suggested: null };
  }

  if (f.logic !== undefined && !LOGIC_VALUES.includes(f.logic)) {
    issues.push({ code: 'tag_filter_logic_invalid', where: 'collectionFilterMatch.logic', message: `logic 只能是 ${LOGIC_VALUES.join(' | ')}，实际 ${JSON.stringify(f.logic)}` });
  }

  // open=false 时前端显示「标签过滤 关闭」，条件写了也不生效 —— 静默失效的典型
  if (f.open === false && f.conditions.length > 0) {
    issues.push({
      code: 'tag_filter_disabled',
      where: 'collectionFilterMatch.open',
      message: 'open=false：条件写了但过滤被关闭（前端显示「标签过滤 关闭」，运行时不做任何过滤）',
      suggest: '要生效就写 open: true',
    });
  }

  // open:false + 空 conditions 是「显式关闭」的正常形态（构造器默认就输出它），不算问题。
  // 只有 open 没关却一个条件都没有，才是真的「以为过滤了其实没过滤」。
  if (!f.conditions.length && f.open !== false) {
    issues.push({
      code: 'tag_filter_no_conditions',
      where: 'collectionFilterMatch.conditions',
      message: 'open 未关闭但 conditions 为空：等于不过滤（权限场景下会返回全量，比返回空更危险）',
    });
  }

  const tagMeta = new Map((tags || []).map(t => [t.tag, t.tagType]));
  const suggestedConditions = [];

  f.conditions.forEach((c, i) => {
    const at = `collectionFilterMatch.conditions[${i}]`;
    if (!c || typeof c !== 'object') {
      issues.push({ code: 'tag_filter_condition_invalid', where: at, message: '条件项必须是对象' });
      return;
    }
    const field = c.field || 'tag';
    const suggested = { ...c, field };

    if (field !== 'tag') {
      // 文件属性字段：createTime / collectionId
      const ops = FIELD_OPERATORS[field];
      if (!ops) {
        issues.push({ code: 'tag_filter_field_unknown', where: `${at}.field`, message: `field 只能是 tag / createTime / collectionId，实际 ${JSON.stringify(field)}` });
        return;
      }
      if (!ops.includes(c.op)) {
        issues.push({
          code: 'tag_filter_op_not_allowed',
          where: `${at}.op`,
          message: `${field} 只支持 ${ops.join(' / ')}，实际 ${JSON.stringify(c.op)}`,
        });
        suggested.op = ops[0];
      }
      suggestedConditions.push(suggested);
      return;
    }

    // ---- 标签条件 ----
    if (!c.tag) {
      issues.push({ code: 'tag_filter_tag_missing', where: `${at}.tag`, message: '缺少 tag（标签名）' });
    } else if (tags) {
      if (!tagMeta.has(c.tag)) {
        issues.push({
          code: 'tag_filter_tag_not_found',
          where: `${at}.tag`,
          message: `知识库里没有名为「${c.tag}」的标签维度；现有：${[...tagMeta.keys()].join(', ') || '（无）'}`,
        });
      } else if (c.tagType && c.tagType !== tagMeta.get(c.tag)) {
        // ① 号事故：tagType 写错 → 前端操作符下拉选不上 → 显示「选择条件」
        issues.push({
          code: 'tag_filter_tag_type_mismatch',
          where: `${at}.tagType`,
          message: `标签「${c.tag}」的真实类型是 ${tagMeta.get(c.tag)}，条件里写的是 ${c.tagType}`
            + `（前端按 tagType 取操作符表，写错会让「比较方式」下拉匹配不到值，显示成「选择条件」）`,
          suggest: `tagType 改成 "${tagMeta.get(c.tag)}"`,
        });
        suggested.tagType = tagMeta.get(c.tag);
      }
    }

    // tagType 缺失 → 前端无法渲染操作符下拉
    const effectiveType = suggested.tagType || c.tagType;
    if (!effectiveType) {
      issues.push({
        code: 'tag_filter_tag_type_missing',
        where: `${at}.tagType`,
        message: '缺少 tagType：前端按它选操作符表，缺了会显示成「选择条件」占位',
        suggest: tags ? `用真实类型 "${tagMeta.get(c.tag) || UI_TAG_TYPES[0]}"` : `补 tagType（${TAG_TYPES.join(' / ')}），在线校验：fastgpt ds tag check <datasetId> --file <dsl.json>`,
      });
      if (tags && tagMeta.has(c.tag)) suggested.tagType = tagMeta.get(c.tag);
    } else if (!TAG_TYPES.includes(effectiveType)) {
      issues.push({
        code: 'tag_filter_tag_type_invalid',
        where: `${at}.tagType`,
        message: `tagType 只能是 ${TAG_TYPES.join(' / ')}，实际 ${JSON.stringify(effectiveType)}`,
      });
    } else {
      const ops = TAG_OPERATORS[effectiveType];
      if (!c.op) {
        issues.push({ code: 'tag_filter_op_missing', where: `${at}.op`, message: `缺少 op；${effectiveType} 可用：${ops.join(' / ')}` });
        suggested.op = effectiveType === 'array' ? '$contains' : '$eq';
      } else if (!ops.includes(c.op)) {
        // ③ 号事故：op 不在该 tagType 的表里（含漏 $ 前缀）
        const guessMissingDollar = ops.includes(`$${c.op}`);
        issues.push({
          code: 'tag_filter_op_not_allowed',
          where: `${at}.op`,
          message: `tagType=${effectiveType} 时 op 只能是 ${ops.join(' / ')}，实际 ${JSON.stringify(c.op)}`
            + (guessMissingDollar ? `（看起来漏了 $ 前缀，应是 "$${c.op}"）` : ''),
        });
        suggested.op = guessMissingDollar ? `$${c.op}` : (effectiveType === 'array' ? '$contains' : '$eq');
      }
    }

    // ---- valueMode 与 value 形态（② 号事故） ----
    const mode = c.valueMode || 'input';
    if (!VALUE_MODES.includes(mode)) {
      issues.push({ code: 'tag_filter_value_mode_invalid', where: `${at}.valueMode`, message: `valueMode 只能是 ${VALUE_MODES.join(' / ')}，实际 ${JSON.stringify(c.valueMode)}` });
    }
    const op = suggested.op || c.op;
    const needsValue = !NO_VALUE_OPS.has(op);

    if (mode === 'reference') {
      if (needsValue && isRefTuple(c.value)) {
        // 全局变量必须用 VARIABLE_NODE_ID，写节点 id 会拿不到值（画布上看着正常、运行时为空）
        const [srcId, srcKey] = c.value;
        const VARIABLE_NODE = 'VARIABLE_NODE_ID';
        if (nodeIds && !nodeIds.has(srcId) && srcId !== VARIABLE_NODE) {
          issues.push({
            code: 'tag_filter_reference_source_unknown',
            where: `${at}.value`,
            message: `引用源节点「${srcId}」不在工作流里。引用 chatConfig 定义的全局变量必须写 ["${VARIABLE_NODE}","变量名"]`,
            suggest: `["${VARIABLE_NODE}", "${srcKey}"]`,
          });
        } else if (outputMap && outputMap.has(srcId) && !outputMap.get(srcId).has(srcKey)) {
          // 悬空引用：节点在、但没那么个输出 —— 画布引用选择器显示空，运行时取不到值
          const avail = [...outputMap.get(srcId)];
          issues.push({
            code: 'tag_filter_reference_output_unknown',
            where: `${at}.value`,
            message: `引用了 ${srcId} 上不存在的输出 ${srcKey}（可用：${avail.join(', ') || '无'}）`
              + ' —— 画布会显示成空的选择器，运行时过滤条件拿不到值',
            suggest: avail.length ? `["${srcId}", "${avail[0]}"]` : `给 ${srcId} 补一个 ${srcKey} 输出`,
          });
        }
      } else if (needsValue && !isRefTuple(c.value)) {
        issues.push({
          code: 'tag_filter_reference_invalid',
          where: `${at}.value`,
          message: `valueMode=reference 时 value 必须是引用二元组 ["nodeId","outputKey"]，实际 ${JSON.stringify(c.value)?.slice(0, 60)}`,
          suggest: 'value 改成 ["VARIABLE_NODE_ID","变量名"] 或改成 valueMode:"input" 直接写值',
        });
      }
    } else if (needsValue) {
      const t = suggested.tagType || c.tagType;
      if (t === 'array' && !Array.isArray(c.value)) {
        issues.push({
          code: 'tag_filter_value_shape',
          where: `${at}.value`,
          message: `array 标签在 valueMode=input 时 value 必须是数组，实际 ${JSON.stringify(c.value)}`
            + '（前端用 options 下拉匹配，字符串匹配不到任何选项 → 值栏空白）',
          suggest: `改成 ${JSON.stringify([c.value].flat().filter(v => v != null))}`,
        });
        suggested.value = [c.value].flat().filter(v => v != null);
      } else if (t === 'number' && typeof c.value !== 'number' && c.value !== undefined && c.value !== '') {
        issues.push({ code: 'tag_filter_value_shape', where: `${at}.value`, message: `number 标签要求数字，实际 ${JSON.stringify(c.value)}` });
        if (!Number.isNaN(Number(c.value))) suggested.value = Number(c.value);
      } else if (t === 'datetime' && typeof c.value === 'number' && c.value < 1e11) {
        issues.push({ code: 'tag_filter_value_shape', where: `${at}.value`, message: `datetime 标签要求毫秒或 ISO 字符串，实际 ${c.value}（像秒级时间戳）` });
      }
    }

    suggestedConditions.push(suggested);
  });

  const suggested = issues.length
    ? { logic: LOGIC_VALUES.includes(f.logic) ? f.logic : 'AND', open: true, conditions: suggestedConditions }
    : null;

  return { ok: issues.length === 0, version: 'structured', issues, suggested };
}

/**
 * 从工作流 DSL 里挑出所有 datasetSearch 节点的标签过滤条件（供 lint / ds tag check 使用）。
 * @returns {Array<{nodeId:string, datasetIds:string[], raw:any}>}
 */
export function collectTagFilters(nodes = []) {
  const out = [];
  for (const n of nodes) {
    if (n.flowNodeType !== 'datasetSearchNode') continue;
    const inp = (n.inputs || []).find(i => i.key === 'collectionFilterMatch');
    const version = (n.inputs || []).find(i => i.key === 'collectionFilterVersion')?.value;
    // 有 version 却没 match：前端会进入「标签过滤已启用但没条件」的状态，
    // 「比较方式」下拉渲染成占位「选择条件」。这是真实事故，必须报，不能跳过。
    if (!inp || inp.value === undefined || inp.value === null || inp.value === '') {
      if (version !== undefined) {
        const dsIds0 = ((n.inputs || []).find(i => i.key === 'datasets')?.value || [])
          .map(d => (typeof d === 'string' ? d.split(':')[0] : d?.datasetId)).filter(Boolean);
        out.push({ nodeId: n.nodeId, datasetIds: dsIds0, raw: null, version, missing: true });
      }
      continue;
    }
    const dsIds = ((n.inputs || []).find(i => i.key === 'datasets')?.value || [])
      .map(d => (typeof d === 'string' ? d.split(':')[0] : d?.datasetId))
      .filter(Boolean);
    out.push({ nodeId: n.nodeId, datasetIds: dsIds, raw: inp.value, version });
  }
  return out;
}
