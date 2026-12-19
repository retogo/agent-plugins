// Strict validator for the JSON Schema subset used by references/*.schema.json
// (type, enum, const, required, properties, additionalProperties:false, items, minimum, minLength, $ref to #/$defs).

import type { Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';

export function validate(schema: Json, value: unknown, root: Json = schema, path = '$'): string[] {
  const errors: string[] = [];
  const check = (s: Json, v: Json, p: string): void => {
    if (s.$ref) {
      const name = s.$ref.replace('#/$defs/', '');
      return check(root.$defs[name], v, p);
    }
    const types: string[] = [s.type ?? []].flat();
    if (types.length && !types.some((t) => matchesType(t, v))) {
      errors.push(`${p}: expected ${types.join('|')}, got ${JSON.stringify(v)}`);
      return;
    }
    if (s.enum && !s.enum.includes(v)) errors.push(`${p}: ${JSON.stringify(v)} not in ${s.enum.join(',')}`);
    if (s.const !== undefined && s.const !== v) errors.push(`${p}: expected const ${s.const}`);
    if (typeof v === 'number' && s.minimum !== undefined && v < s.minimum) errors.push(`${p}: below ${s.minimum}`);
    if (typeof v === 'string' && s.minLength !== undefined && v.length < s.minLength) errors.push(`${p}: too short`);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const key of s.required ?? []) if (!(key in v)) errors.push(`${p}: missing ${key}`);
      for (const [key, sub] of Object.entries(v)) {
        if (s.properties?.[key]) check(s.properties[key], sub, `${p}.${key}`);
        else if (s.additionalProperties === false) errors.push(`${p}: unexpected property ${key}`);
      }
    }
    if (Array.isArray(v) && s.items) v.forEach((item, i) => check(s.items, item, `${p}[${i}]`));
  };
  check(schema, value, path);
  return errors;
}

function matchesType(type: string, v: unknown): boolean {
  switch (type) {
    case 'null':
      return v === null;
    case 'array':
      return Array.isArray(v);
    case 'object':
      return v !== null && typeof v === 'object' && !Array.isArray(v);
    case 'integer':
      return Number.isInteger(v);
    default:
      return typeof v === type;
  }
}
