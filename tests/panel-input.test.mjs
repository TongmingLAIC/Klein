import test from 'node:test';
import assert from 'node:assert/strict';
import {parseTaskInput} from '../runtime/extension/input.js';
test('panel preserves prose, escaped quotes and backslashes while accepting structural trailing commas',()=>{
 const value={title:'literal ,} and , ]',body:'quoted " ,} slash \\ , ]\n正文',nested:[',}',{key:' , ]'}]};
 assert.deepEqual(parseTaskInput(JSON.stringify(value)),value);
 assert.deepEqual(parseTaskInput('{"text":" ,} ","list":[" , ]",],}'),{text:' ,} ',list:[' , ]']});
 for(const invalid of ['{,}','[, ]','{"a":,}','{"a":1,,}','[1,,]','{"a":"unterminated}'])assert.throws(()=>parseTaskInput(invalid));
});
