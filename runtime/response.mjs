// Serialized into the page for inert HTML parsing; JSON projection also runs in Node.
// Only declared fields leave the reader, never the full HTML or authentication data.
export function decodeResponse({text, response}) {
  const format=response?.format??'json';
  const source=format==='html'?new DOMParser().parseFromString(text,'text/html'):JSON.parse(text);
  if(!response?.fields)return source;
  return Object.fromEntries(Object.entries(response.fields).map(([name,field])=>{
    let value;
    if(format==='html') {
      const nodes=source.querySelectorAll(field.selector);
      // index: 1-based ordinal of the matched element, resolved from a tool
      // argument at request time. Selector uniqueness applies only to the
      // default single-match projection; an indexed field reads its row.
      if(field.index!==undefined) {
        if(!Number.isInteger(field.index)||field.index<1)throw Error('RESPONSE_INDEX_INVALID: '+name);
        if(nodes.length<field.index)throw Error('RESPONSE_INDEX_OUT_OF_RANGE: '+name);
        value=field.attribute?nodes[field.index-1].getAttribute(field.attribute):nodes[field.index-1].textContent;
      } else {
        if(nodes.length!==1)throw Error('RESPONSE_SELECTOR_NOT_UNIQUE: '+name);
        value=field.attribute?nodes[0].getAttribute(field.attribute):nodes[0].textContent;
      }
    } else value=field.pointer===''?source:field.pointer.slice(1).split('/').reduce((v,k)=>v?.[k.replaceAll('~1','/').replaceAll('~0','~')],source);
    if(value===undefined||value===null)throw Error('RESPONSE_FIELD_MISSING: '+name);
    if(field.type==='string'&&typeof value!=='string')throw Error('RESPONSE_STRING_REQUIRED: '+name);
    if(field.pattern){const match=String(value).match(new RegExp(field.pattern));if(match===null||match[1]===undefined)throw Error('RESPONSE_PATTERN_MISMATCH: '+name);value=match[1];}
    if(field.type==='integer'){if(!/^\d+$/.test(String(value)))throw Error('RESPONSE_INTEGER_REQUIRED');value=Number(value);if(!Number.isSafeInteger(value))throw Error('RESPONSE_INTEGER_RANGE');}
    if(field.normalize==='lf')value=String(value).replaceAll('\r\n','\n');
    return [name,value];
  }));
}
// One page of a paginated list scan (row selector + content criteria), for the
// engine's bounded page walk. Like decodeResponse this runs inertly in the
// page; rows never leave the reader — only the declared field extractions of
// the rows that satisfy every active criterion. Absent criteria (missing tool
// argument at request time) are inactive; equals compares trimmed text. The
// page count surface (withPages) is a document-text pattern the page itself
// renders (a pagination control init); it bounds the scan honestly instead of
// guessing. Duplicate/truncated row sets surface as NOT_UNIQUE/NOT_FOUND at
// the engine, never as a silently wrong row.
export function scanPage({text, scan, withPages=false}) {
  const source=new DOMParser().parseFromString(text,'text/html');
  const page={matches:[]};
  if(withPages) {
    const counted=source.documentElement.textContent.match(new RegExp(scan.pages.pattern));
    if(counted===null||counted[1]===undefined)throw Error('SCAN_PAGES_PATTERN');
    page.pages=Number(counted[1]);
    if(!Number.isSafeInteger(page.pages)||page.pages<0)throw Error('SCAN_PAGES_INVALID');
  }
  const active=scan.criteria.filter(c=>c.needle!==undefined);
  for(const row of source.querySelectorAll(scan.row)) {
    const hit=active.every(criterion=>{
      const cell=criterion.cell===undefined?row:row.querySelector(criterion.cell);
      if(!cell)throw Error('SCAN_CRITERION_CELL_MISSING: '+criterion.arg);
      const value=criterion.attribute?cell.getAttribute(criterion.attribute):cell.textContent;
      if(value===undefined||value===null)throw Error('SCAN_CRITERION_VALUE_MISSING: '+criterion.arg);
      return String(value).trim()===String(criterion.needle).trim();
    });
    if(!hit)continue;
    page.matches.push(Object.fromEntries(Object.entries(scan.fields).map(([name,field])=>{
      const target=field.cell===undefined?row:row.querySelector(field.cell);
      if(!target)throw Error('SCAN_FIELD_CELL_MISSING: '+name);
      let value=field.attribute?target.getAttribute(field.attribute):target.textContent;
      if(value===undefined||value===null)throw Error('RESPONSE_FIELD_MISSING: '+name);
      if(field.pattern){const match=String(value).match(new RegExp(field.pattern));if(match===null||match[1]===undefined)throw Error('RESPONSE_PATTERN_MISMATCH: '+name);value=match[1];}
      if(field.type==='integer'){if(!/^\d+$/.test(String(value)))throw Error('RESPONSE_INTEGER_REQUIRED: '+name);value=Number(value);}
      if(field.type==='string'&&typeof value!=='string')throw Error('RESPONSE_STRING_REQUIRED: '+name);
      if(field.normalize==='lf')value=String(value).replaceAll('\r\n','\n');
      return [name,value];
    })));
  }
  return page;
}
