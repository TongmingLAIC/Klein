import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validateBindings, check } from './contract.mjs';
export const digest = value => createHash('sha256').update(typeof value==='string'||Buffer.isBuffer(value)?value:JSON.stringify(value)).digest('hex');
export function loadGraphPackage(path) {
  const pkg=typeof path==='string'?JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,'')):structuredClone(path);
  check(pkg.schema==='mcp.runtime/2','PACKAGE_VERSION');
  check(pkg.revision===digest(pkg.content),'PACKAGE_CHANGED');
  validateBindings(pkg.content.plan,pkg.content.catalog,pkg.content.bindings);
  return pkg;
}
