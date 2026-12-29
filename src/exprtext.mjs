// Source text for an expression node, shared by the interpreter's evidence
// records and the Rust backend so both engines describe a check identically.
export function describeExpr(node) {
  switch (node.kind) {
    case 'Binary': return `${describeExpr(node.left)} ${node.op} ${describeExpr(node.right)}`;
    case 'Unary': return `${node.op}${describeExpr(node.operand)}`;
    case 'Field': return `${describeExpr(node.object)}.${node.field}`;
    case 'Ident': return node.name;
    case 'Number': return node.unit ? `${node.value} ${node.unit}` : String(node.value);
    case 'Bool': return String(node.value);
    case 'String': return JSON.stringify(node.value);
    case 'Call': return `${node.callee?.name ?? node.callee?.kind ?? '?'}(${(node.args || []).map(describeExpr).join(', ')})`;
    case 'Cast': return `(${describeExpr(node.expr)} as ${node.type?.name ?? node.type?.base ?? '?'})`;
    // A unit conversion is a representation of the same quantity, inserted by
    // the checker. The evidence names the check *as written*, so the conversion
    // is not shown: `cfg.x / cfg.t >= 1.0 km/min` is the check the author wrote
    // and the one that was evaluated. (The conversion itself is visible in the
    // IR, where a reader looking at mechanics would look.)
    case 'Convert': return describeExpr(node.expr);
    case 'Index': return `${describeExpr(node.object)}[${describeExpr(node.index)}]`;
    case 'RecordLit': return `${node.record ?? node.name ?? 'record'}{${(node.fields || []).map((f) => `${f.name}: ${describeExpr(f.expr)}`).join(', ')}}`;
    default: return node.kind;
  }
}
