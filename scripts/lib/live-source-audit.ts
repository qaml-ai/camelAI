import { parse } from 'acorn';
import type { DynamicWorkerModule } from '../../workers/main/src/dynamic-worker-registry';

type Node = { type: string; [key: string]: unknown };
function node(value: unknown): value is Node { return !!value && typeof value === 'object' && 'type' in value; }
/** A cold fenced instance must not run the customer constructor to discover RPC
 * fields. Statically enumerate them and refuse dynamic property names. */
export function auditLiveSource(modules: Record<string, DynamicWorkerModule>): string[] {
  const methods = new Set<string>();
  const callable = (value: unknown) => node(value) && ['ArrowFunctionExpression', 'FunctionExpression'].includes(value.type);
  const propertyName = (key: unknown, computed: unknown): string => {
    if (node(key) && !computed && key.type === 'Identifier') return String(key.name);
    if (node(key) && key.type === 'Literal' && typeof key.value === 'string') return key.value;
    throw new Error('Computed RPC method names are not supported by live migration');
  };
  for (const module of Object.values(modules)) {
    if (module.type !== 'js') continue;
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (!node(value)) return;
      if (value.type === 'ImportDeclaration' && node(value.source) && value.source.value === 'cloudflare:workers' && Array.isArray(value.specifiers)) {
        for (const specifier of value.specifiers) {
          if (node(specifier) && (specifier.type === 'ImportNamespaceSpecifier' || (node(specifier.imported) && (specifier.imported.name === 'waitUntil' || specifier.imported.value === 'waitUntil')))) throw new Error('Module waitUntil bypasses Durable Object admission; use ctx.waitUntil before live migration');
        }
      }
      if (value.type === 'ImportExpression' && node(value.source) && value.source.value === 'cloudflare:workers') throw new Error('Dynamic cloudflare:workers imports bypass live admission audit');

      if ((value.type === 'Identifier' && value.name === 'WebSocketPair') || (value.type === 'MemberExpression' && node(value.property) && (value.property.name === 'accept' || value.property.value === 'accept'))) throw new Error('WebSocketPair/accept() requires a separate connection-drain migration; live switch refused');
      if (value.type === 'PropertyDefinition' && !(node(value.key) && value.key.type === 'PrivateIdentifier') && callable(value.value)) methods.add(propertyName(value.key, value.computed));
      if (value.type === 'AssignmentExpression' && value.operator === '=' && callable(value.right) && node(value.left) && value.left.type === 'MemberExpression' && node(value.left.object) && value.left.object.type === 'ThisExpression') methods.add(propertyName(value.left.property, value.left.computed));
      Object.values(value).forEach(visit);
    };
    visit(parse(module.content, { ecmaVersion: 'latest', sourceType: 'module' }));
  }
  return [...methods].sort();
}
