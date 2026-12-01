import test from 'node:test';
import assert from 'node:assert/strict';
import {describeError,labelOf} from '../runtime/extension/errors.js';

// The sidebar and the OpenClaw chat-side supervision share one stop-code
// renderer (runtime/extension/errors.js). These lines are user-facing copy:
// field-suffixed codes must resolve to the task card's own labels, unknown
// codes pass through unchanged, and nothing renders as a bare English code.
const state={task:{parameters:[{name:'value',label:'货物价值（最短数字形式，如 300 或 1.85）'},{name:'assignee',label:'负责人'}]}};

test('labelOf resolves the task card wording',()=>{
  assert.equal(labelOf(state,'value'),'货物价值（最短数字形式，如 300 或 1.85）');
  assert.equal(labelOf(state,'unknown'),'unknown');
  assert.equal(labelOf(null,'value'),'value');
  assert.equal(labelOf({task:{parameters:[{name:'second_content',label:'回归 Issue 描述'}]},field_inputs:{content:{from:'input',path:'/second_content'}}},'content'),'回归 Issue 描述');
});

test('field-suffixed stop codes render with the field label',()=>{
  assert.equal(describeError('INVALID_FIELD: value',state),'「货物价值（最短数字形式，如 300 或 1.85）」填写的内容不符合任务要求的格式，请对照任务说明检查该字段。');
  assert.match(describeError('READBACK_MISMATCH: assignee',state),/^「负责人」保存后的实际内容与填写的不一致/);
});

test('exact and prefixed codes map to plain guidance',()=>{
  assert.match(describeError('WRITE_OUTCOME_UNKNOWN',state),/核实页面上的实际保存结果，不要重复提交/);
  assert.match(describeError('FORM_DOCUMENT_CHANGED',state),/表单页已被切换或刷新/);
  assert.match(describeError('INVALID_INPUT: must match pattern "^x$"',state),/^任务参数不符合要求/);
  assert.match(describeError('READ_HTTP_503',state),/查询数据失败（503）/);
  // Unknown codes and pre-translated local messages pass through untouched.
  assert.equal(describeError('SOME_FUTURE_CODE',state),'SOME_FUTURE_CODE');
  assert.equal(describeError('任务参数 JSON 有语法错误。',state),'任务参数 JSON 有语法错误。');
  assert.equal(describeError('',state),'');
});
