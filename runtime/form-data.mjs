import { check,equal } from './contract.mjs';
// Verify the actual native request, including duplicate fields and native defaults.
// Authentication fields are presence-checked and never returned or persisted.
export async function verifyRequestBody(request,expected) {
  const form=expected.encoding==='form-data'?await new Response(request.postDataBuffer(),{headers:{'Content-Type':request.headers()['content-type']}}).formData():null;
  if(!form && !expected.native_fields) {
    // A bodyless write (a GET navigation delete): no post data and no expected
    // body are the same contract — anything else still mismatches.
    const posted=request.postDataJSON();
    check(equal(posted===null||posted===undefined?undefined:posted,expected.body),'WRITE_ARGUMENTS_MISMATCH');
    return;
  }
  const wanted=expected.body??{},native=expected.native_fields??{},names=new Set([...Object.keys(wanted),...Object.keys(native)]);
  const parsed=form?null:request.postDataJSON();
  check(parsed && typeof parsed==='object' && !Array.isArray(parsed) || form,'WRITE_FIELDS_MISMATCH');
  const keysOf=form?[...new Set(form.keys())]:Object.keys(parsed??{});
  check(equal([...new Set(keysOf)].sort(),[...names].sort()),form?'FORM_DATA_FIELDS_MISMATCH':'WRITE_FIELDS_MISMATCH');
  for(const name of names) {
    if(form) {
      const all=form.getAll(name);check(all.length===1 && typeof all[0]==='string','FORM_DATA_AMBIGUOUS_OR_FILE');
      if(Object.hasOwn(wanted,name))check(all[0].replaceAll('\r\n','\n')===String(wanted[name]).replaceAll('\r\n','\n'),'WRITE_ARGUMENTS_MISMATCH');
      else if(native[name].opaque)check(all[0].length>0,'NATIVE_AUTH_FIELD_MISSING');
      else check(all[0]===native[name].literal,'NATIVE_FIELD_CHANGED: '+name);
    } else {
      // Native urlencoded/JSON writes: string-valued fields only, checked by name set.
      const value=parsed[name];
      check(typeof value==='string','WRITE_FIELD_NOT_STRING: '+name);
      if(Object.hasOwn(wanted,name))check(value.replaceAll('\r\n','\n')===String(wanted[name]).replaceAll('\r\n','\n'),'WRITE_ARGUMENTS_MISMATCH');
      else if(native[name].opaque)check(value.length>0,'NATIVE_AUTH_FIELD_MISSING');
      else check(value===native[name].literal,'NATIVE_FIELD_CHANGED: '+name);
    }
  }
}
