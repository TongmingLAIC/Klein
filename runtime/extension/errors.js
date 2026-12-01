// Plain-language rendering of runtime stop codes, shared by the side panel
// (same extension directory) and the OpenClaw plugin's launcher supervision
// (dynamically imported from the packed runtime snapshot), so the sidebar and
// the chat side explain the same failure with the same words. No Node or
// browser APIs here: the module must load in both worlds.
export const labelOf=(state,name)=>{
  const binding=state?.field_inputs?.[name];
  const inputName=binding?.from==='input'&&/^\/[^/]+$/.test(binding.path??'')
    ?binding.path.slice(1).replaceAll('~1','/').replaceAll('~0','~'):name;
  return state?.task?.parameters?.find(parameter=>parameter.name===inputName)?.label??name;
};
// Exact-code lines: what happened and what to do, never a bare code.
const errors={STATE_VERSION_CONFLICT:'页面状态已更新，请根据最新状态再次交还。',TAKEOVER_UNAVAILABLE:'当前暂时无法接管，请等待状态更新。',HANDOFF_UNAVAILABLE:'当前没有可交还的任务。',RUNTIME_BUSY:'上一项操作尚未结束，请查看当前状态。',RECOVERY_REQUIRED:'存在未核实的写入，已停止执行且不会自动续跑。页面已交还，请先核实实际保存结果，不要重复提交。',GRAPH_RESTART_REQUIRES_REVIEW:'同一运行目录不能重复执行任务，请用新目录重新启动。',
  WRITE_OUTCOME_UNKNOWN:'保存结果未能确认。任务已停止：请核实页面上的实际保存结果，不要重复提交。',
  WRITE_RESPONSE_FAILED:'保存请求没有成功返回。任务已停止：请核实页面上的实际保存结果，不要重复提交。',
  HUMAN_SUBMISSION_OUTCOME_UNKNOWN:'已看到你的提交，但未能确认保存结果。请核实页面上的实际保存结果，不要重复提交。',
  HUMAN_SUBMISSION_SNAPSHOT_MISSING:'未能读取你提交时的表单内容。请核实页面上的实际保存结果，不要重复提交。',
  FORM_DOCUMENT_CHANGED:'任务使用的表单页已被切换或刷新，无法继续核对。请核实实际保存结果；如需完成剩余任务，请重新发起。',
  MULTIPLE_WRITES:'检测到多次提交。任务已停止：请核实页面上的实际保存结果，不要重复提交。',
  PAGE_OWNER_CHANGED:'页面被刷新或跳转，运行环境已失效。请核实实际保存结果后重新发起任务。',
  ORIGIN_CHANGED:'页面离开了协作站点，运行环境已失效。请核实实际保存结果后重新发起任务。',
  PACKAGE_CHANGED:'任务包在运行中发生了变化，已停止执行。请核实实际保存结果后重新发起任务。',
  IDENTITY_MISSING:'未能确认当前登录身份。请确认页面仍在登录状态后重试。',
  PRINCIPAL_CHANGED:'页面登录身份发生了变化。为避免写错账号，任务已停止；请核实实际保存结果后重新发起。',
  RECORD_MISSING:'保存后未能查到刚提交的记录。请核实页面上的实际保存结果，不要重复提交。',
  NATIVE_FORM_INVALID:'表单自身的校验未通过（如必填项为空）。请在页面上补全后再交还。'};
// Codes suffixed with a field name ("INVALID_FIELD: value") render with the
// task card's own label for that field, so the wording matches what the user
// read when starting the task.
const fieldErrors={INVALID_FIELD:'填写的内容不符合任务要求的格式，请对照任务说明检查该字段。',READBACK_MISMATCH:'保存后的实际内容与填写的不一致，请以页面上的实际结果为准核实。',FILL_NOT_APPLIED:'没有成功写入页面表单，请核实该字段在页面上的当前内容。'};
export function describeError(message,state) {
  if(!message)return '';
  if(errors[message])return errors[message];
  if(message.startsWith('READ_HTTP_'))return `向原网页查询数据失败（${message.slice('READ_HTTP_'.length)}）。请确认页面可用后重新发起任务。`;
  const at=message.indexOf(': ');
  if(at>0) {
    const code=message.slice(0,at),suffix=message.slice(at+2);
    if(code==='INVALID_INPUT')return '任务参数不符合要求，请展开「编辑任务参数（JSON）」检查各字段的格式。';
    const field=fieldErrors[code];
    // Only known field-suffixed codes get label treatment; anything else
    // passes through untranslated rather than guessing.
    if(field&&/^[A-Za-z0-9_]+$/.test(suffix))return `「${labelOf(state,suffix)}」${field}`;
  }
  return message;
}
