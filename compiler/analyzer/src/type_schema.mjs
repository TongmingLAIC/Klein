// TypeScript declarations are hints about the client contract, not server verification.
export function typeSchema(annotation, at, {owner, paths, resolveModule}, seen=new Set(), depth=0) {
  const n=annotation?.type==='TSTypeAnnotation'?annotation.typeAnnotation:annotation;
  if(!n||depth>8)return {};
  const recurse=(node,site=at)=>typeSchema(node,site,{owner,paths,resolveModule},new Set(seen),depth+1);
  const primitive={TSStringKeyword:'string',TSNumberKeyword:'number',TSBooleanKeyword:'boolean',TSNullKeyword:'null'}[n.type];
  if(primitive)return {type:primitive};
  if(n.type==='TSLiteralType') {
    const v=n.literal.value;if(['string','number','boolean'].includes(typeof v))return {type:typeof v,enum:[v]};
    return {};
  }
  if(n.type==='TSArrayType')return {type:'array',items:recurse(n.elementType)};
  if(n.type==='TSUnionType') {
    const children=n.types.map(x=>recurse(x));
    if(children.some(x=>!x.type))return {};
    if(children.every(x=>x.enum))return {type:[...new Set(children.flatMap(x=>x.type))],enum:children.flatMap(x=>x.enum)};
    const kinds=[...new Set(children.flatMap(x=>x.type))];
    if(kinds.every(x=>['string','number','boolean','null'].includes(x)))return {type:kinds};
    if(children.length===2&&children.some(x=>x.type==='null'))return {...children.find(x=>x.type!=='null'),type:kinds};
    return {};
  }
  if(n.type==='TSTypeLiteral'||n.type==='TSInterfaceBody') {
    const properties={},required=[];
    for(const p of n.members||n.body||[]) {
      if(p.type!=='TSPropertySignature'||p.computed)continue;
      const name=p.key.name??p.key.value;if(typeof name!=='string'||['__proto__','constructor','prototype'].includes(name))continue;
      properties[name]=recurse(p.typeAnnotation,p);
      if(!p.optional)required.push(name);
    }
    return {type:'object',properties,required,additionalProperties:true};
  }
  if(n.type==='TSInterfaceDeclaration')return recurse(n.body,n); // inherited unknown fields remain allowed
  if(n.type==='TSTypeAliasDeclaration')return recurse(n.typeAnnotation,n);
  if(n.type==='TSTypeReference'&&n.typeName.type==='Identifier') {
    const name=n.typeName.name,args=n.typeParameters?.params||n.typeArguments?.params||[];
    if(['Array','ReadonlyArray'].includes(name))return {type:'array',items:recurse(args[0])};
    if(name==='Record')return {type:'object',additionalProperties:true};
    if(name==='Partial'||name==='Readonly') {
      const schema=recurse(args[0]);if(name==='Partial'&&schema.type==='object')schema.required=[];return schema;
    }
    const mod=owner.get(at);if(!mod)return {};
    const key=mod.path+'#'+name;if(seen.has(key))return {};seen.add(key);
    let scope=paths.get(at)?.scope;
    while(scope) {
      const declarations=mod.paths.filter(p=>['TSInterfaceDeclaration','TSTypeAliasDeclaration'].includes(p.node.type)&&p.node.id.name===name&&p.scope===scope);
      if(declarations.length===1)return typeSchema(declarations[0].node,declarations[0].node,{owner,paths,resolveModule},seen,depth+1);
      if(declarations.length>1)return {};
      scope=scope.parent;
    }
    for(const p of mod.paths)if(p.node.type==='ImportDeclaration') {
      const spec=p.node.specifiers.find(x=>x.local.name===name);if(!spec)continue;
      const target=resolveModule(mod,p.node.source.value);if(!target)return {};
      const imported=spec.imported?.name||'default';
      const declaration=target.paths.find(p=>['TSInterfaceDeclaration','TSTypeAliasDeclaration'].includes(p.node.type)&&p.node.id.name===imported&&!p.getFunctionParent());
      if(declaration)return typeSchema(declaration.node,declaration.node,{owner,paths,resolveModule},seen,depth+1);
    }
  }
  return {};
}
