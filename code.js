figma.showUI(__html__, { width: 420, height: 420 });

const DETAIL_LIMIT = 50;

function isVariableAlias(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.id !== 'string') return false;

  // Some binding surfaces return { id } while others include { type: 'VARIABLE_ALIAS', id }.
  if (value.type === undefined) return true;
  return value.type === 'VARIABLE_ALIAS';
}

function createSummary() {
  return {
    converted: 0,
    skipped: 0,
    errors: 0,
    details: []
  };
}

function pushDetail(summary, detail) {
  if (summary.details.length < DETAIL_LIMIT) {
    summary.details.push(detail);
  }
}

function collectNodes(selection) {
  const nodes = [];

  function visit(node) {
    nodes.push(node);
    if ('children' in node && Array.isArray(node.children)) {
      for (const child of node.children) {
        visit(child);
      }
    }
  }

  for (const node of selection) {
    visit(node);
  }

  return nodes;
}

function getCollectionById(cache, collectionId) {
  if (!collectionId) return null;
  if (!cache.collections.has(collectionId)) {
    cache.collections.set(collectionId, figma.variables.getVariableCollectionById(collectionId) || null);
  }
  return cache.collections.get(collectionId);
}

function getVariableById(cache, variableId) {
  if (!variableId) return null;
  if (!cache.variables.has(variableId)) {
    cache.variables.set(variableId, figma.variables.getVariableById(variableId) || null);
  }
  return cache.variables.get(variableId);
}

function buildVariableNameIndexes(cache) {
  if (cache.variablesByCollectionAndName && cache.variablesByName) {
    return;
  }

  cache.variablesByCollectionAndName = new Map();
  cache.variablesByName = new Map();

  const locals = figma.variables.getLocalVariables();
  for (const variable of locals) {
    cache.variables.set(variable.id, variable);

    const collectionKey = `${variable.variableCollectionId}::${variable.name}`;
    cache.variablesByCollectionAndName.set(collectionKey, variable);

    if (!cache.variablesByName.has(variable.name)) {
      cache.variablesByName.set(variable.name, []);
    }
    cache.variablesByName.get(variable.name).push(variable);
  }
}

function findNonUnderscoreNameMatch(sourceVariable, cache) {
  if (!sourceVariable || !sourceVariable.name || !sourceVariable.name.startsWith('_')) {
    return { ok: false, reason: 'invalid-source-variable-name' };
  }

  buildVariableNameIndexes(cache);
  const targetName = sourceVariable.name.slice(1);
  if (!targetName) {
    return { ok: false, reason: 'empty-target-name' };
  }

  const sameCollectionKey = `${sourceVariable.variableCollectionId}::${targetName}`;
  const sameCollectionMatch = cache.variablesByCollectionAndName.get(sameCollectionKey);
  if (sameCollectionMatch && !sameCollectionMatch.name.startsWith('_')) {
    return { ok: true, variable: sameCollectionMatch };
  }

  const byName = cache.variablesByName.get(targetName) || [];
  const nonUnderscoreMatches = byName.filter((v) => !v.name.startsWith('_'));

  if (nonUnderscoreMatches.length === 1) {
    return { ok: true, variable: nonUnderscoreMatches[0] };
  }

  if (nonUnderscoreMatches.length > 1) {
    return { ok: false, reason: 'ambiguous-name-match' };
  }

  return { ok: false, reason: 'name-match-not-found' };
}

function getModeIdForCollection(node, collection) {
  const explicitModes = node.explicitVariableModes || {};
  if (explicitModes[collection.id]) {
    return explicitModes[collection.id];
  }

  const resolvedModes = node.resolvedVariableModes || {};
  if (resolvedModes[collection.id]) {
    return resolvedModes[collection.id];
  }

  return collection.defaultModeId;
}

function resolveFirstNonUnderscoreVariable(startVariable, node, cache) {
  const visited = new Set();
  let current = startVariable;

  while (true) {
    if (!current) {
      return { ok: false, reason: 'missing-variable' };
    }

    if (visited.has(current.id)) {
      return { ok: false, reason: 'alias-loop' };
    }
    visited.add(current.id);

    if (!current.name.startsWith('_')) {
      return { ok: true, variable: current };
    }

    const collection = getCollectionById(cache, current.variableCollectionId);
    if (!collection) {
      return { ok: false, reason: 'missing-collection' };
    }

    const modeId = getModeIdForCollection(node, collection);
    if (!modeId) {
      return { ok: false, reason: 'missing-mode' };
    }

    const value = current.valuesByMode ? current.valuesByMode[modeId] : undefined;
    if (value === undefined) {
      return { ok: false, reason: 'missing-mode-value' };
    }

    if (!isVariableAlias(value)) {
      // Fallback: some underscore tokens may be literal in the active mode
      // but alias in another mode. If there is exactly one alias target
      // across modes, use it.
      const aliasIds = new Set();
      if (current.valuesByMode && typeof current.valuesByMode === 'object') {
        for (const modeValue of Object.values(current.valuesByMode)) {
          if (isVariableAlias(modeValue)) {
            aliasIds.add(modeValue.id);
          }
        }
      }

      if (aliasIds.size === 1) {
        const onlyAliasId = Array.from(aliasIds)[0];
        const fallbackNext = getVariableById(cache, onlyAliasId);
        if (!fallbackNext) {
          return { ok: false, reason: 'remote-or-unavailable' };
        }
        current = fallbackNext;
        continue;
      }

      if (aliasIds.size > 1) {
        return { ok: false, reason: 'ambiguous-alias-across-modes' };
      }

      const fallbackByName = findNonUnderscoreNameMatch(current, cache);
      if (fallbackByName.ok) {
        return { ok: true, variable: fallbackByName.variable };
      }

      return { ok: false, reason: 'underscore-not-aliased-to-variable' };
    }

    const next = getVariableById(cache, value.id);
    if (!next) {
      return { ok: false, reason: 'remote-or-unavailable' };
    }
    current = next;
  }
}

function collectBindings(node) {
  const bindings = [];

  const nodeBoundVariables = node.boundVariables || {};
  for (const [field, value] of Object.entries(nodeBoundVariables)) {
    if (field === 'fills' || field === 'strokes' || field === 'effects' || field === 'layoutGrids') {
      continue;
    }

    if (isVariableAlias(value)) {
      bindings.push({
        kind: 'direct',
        field,
        alias: value,
        bindingPath: field
      });
      continue;
    }

    if (field === 'componentProperties' && value && typeof value === 'object') {
      for (const [propertyName, propertyAlias] of Object.entries(value)) {
        if (isVariableAlias(propertyAlias)) {
          bindings.push({
            kind: 'componentProperty',
            field: propertyName,
            alias: propertyAlias,
            bindingPath: `componentProperties.${propertyName}`
          });
        }
      }
      continue;
    }

    if (field === 'textRangeFills' && Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if (isVariableAlias(value[i])) {
          bindings.push({
            kind: 'textRangeFill',
            index: i,
            alias: value[i],
            bindingPath: `textRangeFills[${i}]`
          });
        }
      }
    }
  }

  const paintProps = ['fills', 'strokes', 'backgrounds'];
  for (const prop of paintProps) {
    const paints = node[prop];
    if (!Array.isArray(paints)) continue;

    for (let i = 0; i < paints.length; i += 1) {
      const paint = paints[i];
      if (!paint || typeof paint !== 'object' || !paint.boundVariables) continue;
      for (const [field, alias] of Object.entries(paint.boundVariables)) {
        if (!isVariableAlias(alias)) continue;
        bindings.push({
          kind: 'paint',
          property: prop,
          index: i,
          field,
          alias,
          bindingPath: `${prop}[${i}].${field}`
        });
      }
    }
  }

  const effects = node.effects;
  if (Array.isArray(effects)) {
    for (let i = 0; i < effects.length; i += 1) {
      const effect = effects[i];
      if (!effect || typeof effect !== 'object' || !effect.boundVariables) continue;
      for (const [field, alias] of Object.entries(effect.boundVariables)) {
        if (!isVariableAlias(alias)) continue;
        bindings.push({
          kind: 'effect',
          property: 'effects',
          index: i,
          field,
          alias,
          bindingPath: `effects[${i}].${field}`
        });
      }
    }
  }

  const layoutGrids = node.layoutGrids;
  if (Array.isArray(layoutGrids)) {
    for (let i = 0; i < layoutGrids.length; i += 1) {
      const grid = layoutGrids[i];
      if (!grid || typeof grid !== 'object' || !grid.boundVariables) continue;
      for (const [field, alias] of Object.entries(grid.boundVariables)) {
        if (!isVariableAlias(alias)) continue;
        bindings.push({
          kind: 'layoutGrid',
          property: 'layoutGrids',
          index: i,
          field,
          alias,
          bindingPath: `layoutGrids[${i}].${field}`
        });
      }
    }
  }

  return bindings;
}

function applyBindingUpdate(node, binding, targetVariable) {
  try {
    if (binding.kind === 'direct') {
      if (typeof node.setBoundVariable !== 'function') {
        return { ok: false, reason: 'unsupported-binding-target' };
      }
      try {
        node.setBoundVariable(binding.field, targetVariable);
      } catch (firstError) {
        // Some API surfaces accept variable IDs for direct bindings.
        node.setBoundVariable(binding.field, targetVariable.id);
      }
      return { ok: true };
    }

    if (binding.kind === 'paint') {
      const items = node[binding.property];
      if (!Array.isArray(items) || !items[binding.index]) {
        return { ok: false, reason: 'missing-binding-container' };
      }
      const updated = figma.variables.setBoundVariableForPaint(
        items[binding.index],
        binding.field,
        targetVariable
      );
      const next = items.slice();
      next[binding.index] = updated;
      node[binding.property] = next;
      return { ok: true };
    }

    if (binding.kind === 'effect') {
      const items = node[binding.property];
      if (!Array.isArray(items) || !items[binding.index]) {
        return { ok: false, reason: 'missing-binding-container' };
      }
      const updated = figma.variables.setBoundVariableForEffect(
        items[binding.index],
        binding.field,
        targetVariable
      );
      const next = items.slice();
      next[binding.index] = updated;
      node[binding.property] = next;
      return { ok: true };
    }

    if (binding.kind === 'layoutGrid') {
      const items = node[binding.property];
      if (!Array.isArray(items) || !items[binding.index]) {
        return { ok: false, reason: 'missing-binding-container' };
      }
      const updated = figma.variables.setBoundVariableForLayoutGrid(
        items[binding.index],
        binding.field,
        targetVariable
      );
      const next = items.slice();
      next[binding.index] = updated;
      node[binding.property] = next;
      return { ok: true };
    }

    if (binding.kind === 'componentProperty' || binding.kind === 'textRangeFill') {
      return { ok: false, reason: 'unsupported-binding-target' };
    }

    return { ok: false, reason: 'unknown-binding-kind' };
  } catch (error) {
    return {
      ok: false,
      reason: error && error.message ? error.message : 'update-failed'
    };
  }
}

function postSummary(summary) {
  figma.ui.postMessage({
    type: 'summary',
    converted: summary.converted,
    skipped: summary.skipped,
    errors: summary.errors,
    details: summary.details
  });
}

function processSelection() {
  const summary = createSummary();
  const selection = figma.currentPage.selection;
  const cache = {
    variables: new Map(),
    collections: new Map()
  };

  if (!selection || selection.length === 0) {
    summary.errors += 1;
    pushDetail(summary, {
      status: 'error',
      nodeId: null,
      nodeName: null,
      bindingPath: null,
      fromVar: null,
      reason: 'No selection. Select at least one node.'
    });
    return summary;
  }

  const nodes = collectNodes(selection);
  for (const node of nodes) {
    const bindings = collectBindings(node);

    for (const binding of bindings) {
      const sourceVariable = getVariableById(cache, binding.alias.id);
      if (!sourceVariable) {
        summary.errors += 1;
        pushDetail(summary, {
          status: 'error',
          nodeId: node.id,
          nodeName: node.name,
          bindingPath: binding.bindingPath,
          fromVar: binding.alias.id,
          reason: 'missing-variable'
        });
        continue;
      }

      if (!sourceVariable.name.startsWith('_')) {
        continue;
      }

      const resolved = resolveFirstNonUnderscoreVariable(sourceVariable, node, cache);
      if (!resolved.ok) {
        summary.skipped += 1;
        pushDetail(summary, {
          status: 'skipped',
          nodeId: node.id,
          nodeName: node.name,
          bindingPath: binding.bindingPath,
          fromVar: sourceVariable.name,
          reason: resolved.reason
        });
        continue;
      }

      if (!resolved.variable || resolved.variable.id === sourceVariable.id) {
        summary.skipped += 1;
        pushDetail(summary, {
          status: 'skipped',
          nodeId: node.id,
          nodeName: node.name,
          bindingPath: binding.bindingPath,
          fromVar: sourceVariable.name,
          toVar: resolved.variable ? resolved.variable.name : null,
          reason: 'already-final-variable'
        });
        continue;
      }

      const applied = applyBindingUpdate(node, binding, resolved.variable);
      if (!applied.ok) {
        summary.errors += 1;
        pushDetail(summary, {
          status: 'error',
          nodeId: node.id,
          nodeName: node.name,
          bindingPath: binding.bindingPath,
          fromVar: sourceVariable.name,
          toVar: resolved.variable.name,
          reason: applied.reason
        });
        continue;
      }

      summary.converted += 1;
      pushDetail(summary, {
        status: 'converted',
        nodeId: node.id,
        nodeName: node.name,
        bindingPath: binding.bindingPath,
        fromVar: sourceVariable.name,
        toVar: resolved.variable.name
      });
    }
  }

  return summary;
}

figma.ui.onmessage = (msg) => {
  if (!msg || typeof msg !== 'object') {
    return;
  }

  if (msg.type === 'cancel') {
    figma.closePlugin();
    return;
  }

  if (msg.type === 'run-conversion') {
    const summary = processSelection();
    postSummary(summary);

    const converted = summary.converted;
    const skipped = summary.skipped;
    const errors = summary.errors;
    figma.notify(`Converted: ${converted} | Skipped: ${skipped} | Errors: ${errors}`);
  }
};
