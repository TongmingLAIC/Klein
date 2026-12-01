// Resolve only files supplied by the caller. Application modules are never imported.
import path from 'node:path';
import {parseExpression} from '@babel/parser';

function literalJSON(node) {
  if(['StringLiteral','NumericLiteral','BooleanLiteral'].includes(node?.type))return node.value;
  if(node?.type==='NullLiteral')return null;
  if(node?.type==='ArrayExpression')return node.elements.map(literalJSON);
  if(node?.type==='ObjectExpression')return Object.fromEntries(node.properties.map(p=>{
    if(p.type!=='ObjectProperty'||p.computed)throw Error('Nonliteral configuration');
    return [p.key.name??p.key.value,literalJSON(p.value)];
  }));
  throw Error('Nonliteral configuration');
}

export function createResolver(sources, modules, diagnostics) {
  const configs=new Map(), packages=new Map();
  for(const file of sources) {
    if(!file.path.endsWith('.json'))continue;
    try {
      const data=literalJSON(parseExpression(file.text));
      if(/(?:^|\/)(?:tsconfig[^/]*|jsconfig)\.json$/.test(file.path))configs.set(file.path,data);
      if(path.posix.basename(file.path)==='package.json' && data.name)packages.set(data.name,{dir:path.posix.dirname(file.path),data});
    } catch {diagnostics.push({code:'configuration_parse_error',path:file.path});}
  }
  const locate=stem=>[stem,...['.ts','.tsx','.js','.jsx','.mjs','.cjs','.vue','/index.ts','/index.tsx','/index.js'].map(s=>stem+s),stem.replace(/\.js$/,'.ts')]
    .map(p=>modules.get(path.posix.normalize(p))).find(Boolean);
  function settings(name,seen=new Set()) {
    if(seen.has(name))return null;
    seen.add(name);const data=configs.get(name);if(!data)return null;
    let inherited={};
    if(typeof data.extends==='string') {
      const base=path.posix.join(path.posix.dirname(name),data.extends);
      const parent=configs.has(base)?base:base+'.json';
      inherited=settings(parent,seen)||{};
    }
    const own=data.compilerOptions||{},dir=path.posix.dirname(name);
    return {base:own.baseUrl!==undefined?path.posix.join(dir,own.baseUrl):inherited.base||dir,
      paths:own.paths||inherited.paths||{},pathsBase:own.paths?(own.baseUrl!==undefined?path.posix.join(dir,own.baseUrl):inherited.base||dir):inherited.pathsBase||dir};
  }
  function resolve(mod,name) {
    if(name.startsWith('.'))return locate(path.posix.join(path.posix.dirname(mod.path),name));
    const ancestors=[...configs.keys()].filter(p=>['tsconfig.json','jsconfig.json'].includes(path.posix.basename(p))&&
      (path.posix.dirname(p)==='.'||mod.path.startsWith(path.posix.dirname(p)+'/'))).sort((a,b)=>b.length-a.length);
    for(const config of ancestors) {
      const opt=settings(config);if(!opt)continue;
      for(const [pattern,targets] of Object.entries(opt.paths).sort((a,b)=>b[0].replace('*','').length-a[0].replace('*','').length)) {
        const [before,after='']=pattern.split('*');
        const match=pattern.includes('*')?name.startsWith(before)&&name.endsWith(after):name===pattern;
        if(!match)continue;
        const part=pattern.includes('*')?name.slice(before.length,after?-after.length:undefined):'';
        if(!Array.isArray(targets)||targets.some(t=>typeof t!=='string')){diagnostics.push({code:'invalid_path_mapping',path:config,pattern});continue;}
        for(const target of targets) {const found=locate(path.posix.join(opt.pathsBase,target.replace('*',part)));if(found)return found;}
      }
      const found=locate(path.posix.join(opt.base,name));if(found)return found;
      break; // nearest project owns bare-name resolution
    }
    const packageName=name.startsWith('@')?name.split('/').slice(0,2).join('/'):name.split('/')[0];
    const pkg=packages.get(packageName);
    if(pkg) {
      const sub=name.slice(packageName.length).replace(/^\//,'');
      const exports=pkg.data.exports;
      const exported=sub?exports?.['./'+sub]:typeof exports==='string'?exports:exports?.['.']??exports;
      if(exports&&sub&&!exported)return null;
      const entry=typeof exported==='string'?exported:exported?.source||exported?.import||exported?.default;
      for(const target of [entry,pkg.data.source,...(exports?[]:[sub,pkg.data.module,pkg.data.main,'index.ts','index.js'])].filter(Boolean)) {
        const found=locate(path.posix.join(pkg.dir,target));if(found)return found;
      }
    }
    return null;
  }
  return resolve;
}
