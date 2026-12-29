// Source text for an expression node, shared by the interpreter's evidence
// records and the Rust backend so both engines describe a check identically.
export function describeExpr(node) {
  switch (node.kind) {
    case 'Binary': return `${describeExpr(node.left)} ${node.op} ${describeExpr(node.right)}`;
    case 'Unary': return `${node.op}${describeExpr(node.operand)}`;
    case 'Field': return `${describeExpr(node.object)}.${node.field}`;
    case 'Ident': return node.name;
    case 'Number': return String(node.value);
    case 'Bool': return String(node.value);
    case 'String': return JSON.stringify(node.value);
    case 'Call': return `${node.callee?.name ?? node.callee?.kind ?? '?'}(${(node.args || []).map(describeExpr).join(', ')})`;
    case 'Cast': return `(${describeExpr(node.expr)} as ${node.type?.name ?? node.type?.base ?? '?'})`;
    case 'Index': return `${describeExpr(node.object)}[${describeExpr(node.index)}]`;
    case 'RecordLit': return `${node.record ?? node.name ?? 'record'}{${(node.fields || []).map((f) => `${f.name}: ${describeExpr(f.expr)}`).join(', ')}}`;
    default: return node.kind;
  }
}
