import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {formOperation} from '../runtime/browser.mjs';
import {collectGraphPage} from '../adaptation/run.mjs';
const binding={driver:'controlled-react',form:'#form',form_state:'react-hook-form',fields:{name:{selector:'#name',codec:'string',change:'event'},options:{state:'options',codec:'json'},cover:{state:'cover',codec:'json'}}};
for(const location of ['provider','hook'])test(`original ${location} form state preserves objects/null and collects types without values`,async()=>{
 const browser=await chromium.launch({headless:true});try{const page=await browser.newPage();await page.setContent('<form id="form"><input id="name"><button>Save</button></form>');
  await page.evaluate(location=>{
   const state={name:'',options:{notify:false,tags:['one']},cover:null},methods={getValues:key=>key?state[key]:state,setValue:(key,value)=>{state[key]=value;},handleSubmit:()=>{},control:{}};
   const form=document.querySelector('form');form.__reactProps$fixture={onSubmit(){}};document.querySelector('#name').__reactProps$fixture={onChange:e=>{state.name=e.target.value;}};
   form.__reactFiber$fixture={return:location==='provider'?{memoizedProps:methods}:{memoizedState:{memoizedState:{current:methods}}}};
  },location);
  const evidence=await collectGraphPage(page,'node',{formStates:[{form:'#form',fields:['options','cover']}]});assert.deepEqual(evidence.forms[0].state_fields,{options:'object',cover:'null'});assert.ok(!JSON.stringify(evidence).includes('notify'));
  await page.evaluate(formOperation,{binding,operation:'fill',values:{name:'Filled',options:{notify:true,tags:[]},cover:null}});
  assert.deepEqual(await page.evaluate(formOperation,{binding,operation:'snapshot'}),{name:'Filled',options:{notify:true,tags:[]},cover:null});
  await page.evaluate(()=>{delete document.querySelector('form').__reactFiber$fixture;});await assert.rejects(page.evaluate(formOperation,{binding,operation:'snapshot'}),/FORM_STATE_UNAVAILABLE/);
 }finally{await browser.close()}
});
