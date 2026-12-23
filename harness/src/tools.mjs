import { createHash } from 'node:crypto';

export function qualifiedToolName(namespace, name) {
  return namespace ? `hns_${createHash('sha256').update(JSON.stringify([namespace, name])).digest('hex').slice(0, 32)}` : name;
}

/** Flatten protocol namespaces for providers that implement only function tools. */
export function flattenTools(tools = []) {
  const table = new Map();
  const flattened = [];
  function add(tool, namespace) {
    if (tool.type === 'namespace') {
      for (const child of tool.tools ?? []) add(child, tool.name);
      return;
    }
    if (!['function', 'custom'].includes(tool.type)) {
      flattened.push(tool); return;
    }
    const name = qualifiedToolName(namespace, tool.name);
    if (table.has(name)) throw new Error(`Duplicate tool name ${name}.`);
    table.set(name, { name: tool.name, namespace });
    flattened.push({ ...tool, name });
  }
  tools.forEach(tool => add(tool));
  return { tools: flattened, table };
}

export function flattenHistoryTools(input) {
  if (!Array.isArray(input)) return input;
  return input.map(item => {
    if (!['function_call', 'custom_tool_call'].includes(item.type) || !item.namespace) return item;
    const { namespace, ...rest } = item;
    return { ...rest, name: qualifiedToolName(namespace, item.name) };
  });
}

export function restoreToolNames(event, table) {
  const restore = item => {
    if (!['function_call', 'custom_tool_call'].includes(item.type)) return item;
    const original = table.get(item.name);
    return original ? { ...item, name: original.name, ...(original.namespace ? { namespace: original.namespace } : {}) } : item;
  };
  if (event.item) event = { ...event, item: restore(event.item) };
  if (event.response?.output) event = { ...event, response: { ...event.response, output: event.response.output.map(restore) } };
  return event;
}
