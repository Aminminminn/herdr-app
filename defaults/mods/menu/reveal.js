// Shows a block of a mod in the layout, such as the Files panel for Open in Files.

// The `hidden` that a layout option gives node `id` now, with the option's label, or null. An
// option's `set` maps a choice ("on" or "off" for a switch) to fields by node id. `values` are
// the options now (`layoutOptions()`); an option without a value has its default.
function optionHidden(root, values, id) {
  let found = null;
  for (const [name, option] of Object.entries(root?.options ?? {})) {
    const value = values?.[name] ?? option?.default;
    const choice = value === true ? "on" : value === false ? "off" : String(value);
    const fields = option?.set?.[choice]?.[id];
    if (fields && typeof fields === "object" && "hidden" in fields) found = { hidden: Boolean(fields.hidden), label: option.label ?? name };
  }
  return found;
}

/**
 * How to show the first block of `mod` in a layout tree (`layout()`), with the layout options
 * now (`values`, as `layoutOptions()` gives them). `{ steps }`: the commands as
 * `[command, args]`, empty when it already shows: each stack on its way selects it, and each
 * hidden node on its way shows. `{ error }` when the commands cannot show it: "missing" (no
 * such block), "no-id" (a node to select or show has no id), or "option" (a layout option
 * hides a node on its way: `layout.show` refuses it), with that option's `label`.
 */
export function revealSteps(root, mod, values = {}) {
  const path = [];
  const find = (node) => {
    if (!node || typeof node !== "object") return false;
    path.push(node);
    if (node.type === "block" && node.content?.mod === mod) return true;
    if (Array.isArray(node.children)) for (const child of node.children) if (find(child)) return true;
    path.pop();
    return false;
  };
  if (!find(root)) return { error: "missing" };
  const steps = [];
  for (let i = 0; i < path.length; i++) {
    const node = path[i], parent = path[i - 1];
    if (parent?.type === "stack" && parent.active !== node.id) {
      if (!parent.id || !node.id) return { error: "no-id" };
      steps.push(["layout.select", { stack: parent.id, child: node.id }]);
    }
    const bound = node.id ? optionHidden(root, values, node.id) : null;
    if (bound?.hidden) return { error: "option", label: bound.label };
    if (!bound && node.hidden) {
      if (!node.id) return { error: "no-id" };
      steps.push(["layout.show", { id: node.id }]);
    }
  }
  return { steps };
}
