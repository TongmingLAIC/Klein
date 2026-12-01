// Runs in the original page. Business edits use native events or the page's
// controlled React callbacks, never Playwright fill/click fallbacks.
export function observeResponses() {
  if(window.__graphFetchObserved)return;
  window.__graphFetchObserved=true;const original=window.fetch;
  window.fetch=async function(...args) {
    const response=await original.apply(this,args),expected=window.__graphExpectedRequest;
    const request=args[0],method=(args[1]?.method??request?.method??'GET').toUpperCase();
    const url=new URL(request instanceof Request?request.url:String(request),location.href).href;
    if(expected && method===expected.method && url===location.origin+expected.path) {
      // Read a clone before the application can navigate away. No request or
      // response is changed, and only the selected operation is observed.
      try {await window.__graphResponse({status:response.status,body:await response.clone().json()});}catch{ /* Node-side timeout preserves unknown outcomes. */ }
    }
    return response;
  };
}
export function formOperation({binding,operation,values,request}) {
  const unique=(selector,root=document)=>{const els=[...root.querySelectorAll(selector)].filter(el=>el.getClientRects().length);if(els.length!==1)throw Error('SELECTOR_NOT_UNIQUE: '+selector);return els[0];};
  const props=el=>{const key=Object.keys(el).find(k=>k.startsWith('__reactProps$'));if(!key)throw Error('REACT_CALLBACK_UNAVAILABLE');return el[key];};
  const form=unique(binding.form);
  // Resolve the nearest original React Hook Form controller, via FormProvider
  // or useForm's ref. Never call arbitrary component functions or inject hooks.
  const formState=()=>{
    if(binding.form_state!=='react-hook-form')throw Error('FORM_STATE_UNSUPPORTED');
    const isController=v=>v&&typeof v.getValues==='function'&&typeof v.setValue==='function'&&typeof v.handleSubmit==='function'&&v.control;
    let fiber=form[Object.keys(form).find(k=>k.startsWith('__reactFiber$'))];
    for(let depth=0;fiber&&depth<40;depth++,fiber=fiber.return){
      const found=new Set();if(isController(fiber.memoizedProps))found.add(fiber.memoizedProps);
      let hook=fiber.memoizedState;for(let i=0;hook&&i<80;i++,hook=hook.next){for(const value of [hook.memoizedState,hook.memoizedState?.current])if(isController(value))found.add(value);}
      if(found.size>1)throw Error('FORM_STATE_AMBIGUOUS');if(found.size===1)return [...found][0];
    }
    throw Error('FORM_STATE_UNAVAILABLE');
  };
  if(operation==='state-evidence'){const state=formState();return Object.fromEntries(Object.entries(state.getValues()).map(([k,v])=>[k,v===null?'null':Array.isArray(v)?'array':typeof v]));}
  const fieldElement=f=>{
    if(!f.widget)return unique(f.selector,form);
    const nodes=form.querySelectorAll(f.selector);if(nodes.length!==1)throw Error('WIDGET_SELECTOR_NOT_UNIQUE');
    const el=nodes[0];if(!el.closest(f.widget.container)?.getClientRects().length)throw Error('WIDGET_NOT_VISIBLE');
    const widget=f.widget.path.reduce((v,k)=>v?.[k],el);
    if(typeof widget?.[f.widget.read]!=='function'||typeof widget?.[f.widget.write]!=='function')throw Error('WIDGET_CALLBACK_UNAVAILABLE');return el;
  };
  const widgetFor=(el,f)=>f.widget.path.reduce((v,k)=>v[k],el);
  const singleSelect=(el,name)=>{if(el.multiple)throw Error('LABEL_SELECT_NOT_SINGLE: '+name);return el;};
  const read=(el,f,name)=>{
    if(f.widget)return widgetFor(el,f)[f.widget.read]();
    if(f.by==='label')return singleSelect(el,name).selectedOptions[0]?.textContent;
    if(f.codec==='boolean')return el.checked;
    if(f.codec==='strings')return [...el.selectedOptions].map(o=>o.value);
    if(f.codec==='number')return el.value===''?undefined:Number(el.value);
    if(f.codec==='json') {try{return JSON.parse(el.value);}catch{return undefined;}}
    return el.value;
  };
  const readWire=(el,name)=>singleSelect(el,name).selectedOptions[0]?.value;
  const readField=(f,name)=>f.state?formState().getValues(f.state):read(fieldElement(f),f,name);
  const collect=()=>({values:Object.fromEntries(Object.entries(binding.fields??{}).map(([k,f])=>[k,readField(f,k)])),wire:Object.fromEntries(Object.entries(binding.fields??{}).filter(([,f])=>f.by==='label').map(([k,f])=>[k,readWire(fieldElement(f),k)]))});
  if(operation==='ready'){try{for(const f of Object.values(binding.fields??{})){if(f.state)formState();else fieldElement(f);}return true;}catch{return false;}}
  if(operation==='snapshot')return collect().values;
  if(operation==='wire')return collect().wire;
  if(operation==='arm') {
    if(form.__graphListener)form.removeEventListener('submit',form.__graphListener,true);
    if(binding.driver==='ajax-button') {
      // Scripted submissions never fire the form submit event; observe the
      // bound trigger click so a human save is still snapshotted natively.
      const button=unique(binding.submitter);
      if(button.__graphClickListener)button.removeEventListener('click',button.__graphClickListener,true);
      button.__graphClickListener=()=>{window.__graphUserSubmitted=true;window.__graphSubmitted(collect());};
      button.addEventListener('click',button.__graphClickListener,true);
    }
    window.__graphUserSubmitted=false;
    form.__graphListener=()=>{window.__graphUserSubmitted=true;window.__graphSubmitted(collect());};
    form.addEventListener('submit',form.__graphListener,true);
    if(binding.driver==='native-form') {
      // Scripted human saves (for example jQuery $form.submit(), which runs the
      // jQuery handlers and then calls the native submit() method) never fire a
      // real submit event; a capture-phase click snapshot keeps the values the
      // human had at the save action. A later real submit overwrites it, and a
      // click without a following write never counts as a submission.
      if(form.__graphClickListener)document.removeEventListener('click',form.__graphClickListener,true);
      form.__graphClickListener=()=>{if(window.__graphUserSubmitted)return;window.__graphSubmitted({...collect(),provisional:true});};
      document.addEventListener('click',form.__graphClickListener,true);
    }
    return;
  }
  if(operation==='fill') {
    for(const [name,value] of Object.entries(values)) {
      const f=binding.fields[name];
      if(f.state){formState().setValue(f.state,value,{shouldDirty:true,shouldValidate:true});continue;}
      const el=fieldElement(f);
      if(el.matches(':disabled') || el.readOnly)throw Error('FIELD_NOT_EDITABLE: '+name);
      if(f.widget){widgetFor(el,f)[f.widget.write](value);continue;}
      const text=f.codec==='json'?JSON.stringify(value):String(value);
      if(f.codec==='boolean')el.checked=value;
      else if(f.codec==='strings')for(const option of el.options)option.selected=value.includes(option.value);
      else if(f.by==='label') {
        // Label-keyed select: match the option by its exact text; the wire value stays the option's own.
        const option=[...singleSelect(el,name).options].find(o=>o.textContent===text);
        if(!option)throw Error('OPTION_LABEL_NOT_FOUND: '+name);
        option.selected=true;
      }
      else el.value=text;
      if(binding.driver==='controlled-react') {
        const change=props(el).onChange;if(typeof change!=='function')throw Error('REACT_CHANGE_UNAVAILABLE');
        const event=new Event('change',{bubbles:true});
        Object.defineProperties(event,{target:{value:el},currentTarget:{value:el},nativeEvent:{value:event}});
        change(f.change==='event'?event:value);
      } else {
        el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));
      }
    }
    return;
  }
  if(operation==='submit') {
    // Native constraint validation only applies to a bound <form>; a fieldless
    // action node binds the action container (for example a confirm dialog),
    // where the page's own trigger handler defines the write contract.
    if(form instanceof HTMLFormElement && !HTMLFormElement.prototype.checkValidity.call(form))throw Error('NATIVE_FORM_INVALID');
    if(request?.encoding==='form-data'||request?.native_fields) {
      // Check the live form before any write: field set and native values must already match.
      const formData=new FormData(form),names=[...Object.keys(request.body??{}),...Object.keys(request.native_fields??{})];
      if(JSON.stringify([...new Set(formData.keys())].sort())!==JSON.stringify(names.sort()))throw Error('FORM_DATA_FIELDS_MISMATCH');
      for(const name of names){const all=formData.getAll(name);if(all.length!==1||typeof all[0]!=='string')throw Error('FORM_DATA_AMBIGUOUS_OR_FILE');const rule=request.native_fields?.[name];if(rule && (rule.opaque?!all[0]:all[0]!==rule.literal))throw Error('NATIVE_FIELD_CHANGED: '+name);}
    }
    if(binding.driver==='native-form')HTMLFormElement.prototype.requestSubmit.call(form,binding.submitter?unique(binding.submitter,form):undefined);
    else if(binding.driver==='ajax-button') {
      // Lift the input cover only around this original-page click: the page's
      // own handler collects the bound fields and issues the request.
      const button=unique(binding.submitter);
      window.__externalControl?.({human:false,automation:true,state:'RUNNING'});
      try{button.click();}finally{window.__externalControl?.({human:false,automation:false,state:'RUNNING'});}
    }
    else {
      const submit=props(form).onSubmit;if(typeof submit!=='function')throw Error('REACT_SUBMIT_UNAVAILABLE');
      const result=submit({target:form,currentTarget:form,type:'submit',preventDefault(){},stopPropagation(){}});
      // Promise rejection is observed; response/readback determines success.
      Promise.resolve(result).catch(()=>{window.__graphSubmitFailed=true;});
    }
  }
}
