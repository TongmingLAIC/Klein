import http from 'node:http';
import { digest } from '../../runtime/package.mjs';
const literal=literal=>({literal}),from=(from,path='')=>({from,path});
export function graphFixture(driver='native-form') {
  const field=(type,intent='required',extra={})=>({schema:{type,...extra},intent});
  const catalog={tools:[
    {name:'identity',effect:'read',request:{method:'GET',path:'/api/me'}},
    {name:'lookup',effect:'read',request:{method:'GET',path:'/api/lookup',query:{q:{arg:'q'}}}},
    {name:'project.create',request:{method:'POST',path:'/api/projects',body:{arg:'body'}}},
    {name:'project.read',request:{method:'GET',path:'/api/projects/{id}'}},
    {name:'task.create',request:{method:'POST',path:'/api/tasks',body:{arg:'body'}}},
    {name:'task.read',request:{method:'GET',path:'/api/tasks/{id}'}}
  ]};
  const projectFields={name:field('string','required',{minLength:1}),quota:field('number'),enabled:field('boolean'),level:field('string','required',{enum:['low','high']}),tags:field('array','required',{items:{type:'string'}})};
  // assignee carries a format pattern like real tasks' constrained fields
  // (e.g. a shortest-numeric-form rule), so a human
  // takeover can submit content the schema rejects; the explicit empty string
  // stays a legal value (empty-value policy tests) and the scripted values
  // used across the suites (Human, human, plugin, human-takeover, …) match.
  const taskFields={projectId:field('number'),title:field('string','required',{minLength:1}),assignee:field('string','confirm',{pattern:'^(?:|[A-Za-z-]+)$'})};
  const form=(id,fields,input,depends_on)=>({id,type:'form',tool:id+'.create',depends_on,fields,input,arguments:{body:from('fields')},verify:{tool:id+'.read',arguments:{id:from('receipt','/data/id')},pointer:'/data',equals:Object.fromEntries(Object.keys(fields).map(k=>[k,'/'+k]))},output:''});
  const plan={schema:'mcp.workflow/2',id:'fixture.project-task',description:'Create a project, then a task inside it. Missing fields keep the filled form and wait for human input.',input_schema:{type:'object',additionalProperties:false,properties:{name:{type:'string',title:'Project name'},quota:{type:'number',title:'Quota'},enabled:{type:'boolean',title:'Enabled'},level:{type:'string',title:'Level'},tags:{type:'array',items:{type:'string'},title:'Tags'},title:{type:'string',title:'Task title'},assignee:{type:'string',title:'Assignee'}}},nodes:[
    {id:'lookup',type:'read',tool:'lookup',arguments:{q:literal('team A')},output:'/data'},
    form('project',projectFields,Object.fromEntries(Object.keys(projectFields).map(k=>[k,from('input','/'+k)])),['lookup']),
    form('task',taskFields,{projectId:from('project','/id'),title:from('input','/title'),assignee:from('input','/assignee')},['project']),
    {id:'optional',type:'read',tool:'task.read',depends_on:['task'],when:{value:from('input','/enabled'),equals:true},arguments:{id:from('task','/id')},output:'/data'}
  ]};
  const fields=types=>Object.fromEntries(Object.entries(types).map(([k,codec])=>[k,{selector:'#'+k,codec,...(driver==='controlled-react'?{change:'event'}:{})}]));
  const bindings={schema:'mcp.bindings/2',identity:{tool:'identity',arguments:{},pointers:['/id']},nodes:{
    lookup:{page:{path:'/lookup'}},
    project:{page:{path:'/projects/new'},driver,form:'#form',fields:fields({name:'string',quota:'number',enabled:'boolean',level:'string',tags:'json'})},
    task:{page:{path:'/tasks/new'},driver,form:'#form',fields:fields({projectId:'number',title:'string',assignee:'string'})},
    optional:{page:{path:'/tasks/{id}'}}
  }};
  const content={plan,catalog,bindings};return {schema:'mcp.runtime/2',revision:digest(content),content};
}
export async function startFixture({fullNavigation=false,unknown=false,slow=false,delayedSubmit=false,loginGate=false}={}) {
  const records={projects:[],tasks:[],items:Array.from({length:14},(_,i)=>({id:i+1,name:'Item '+(i+1)}))};let principal=7;const reads=[];const itemReads=[];
  const app=http.createServer(async(req,res)=>{
    const url=new URL(req.url,'http://fixture');res.setHeader('Content-Type','application/json');
    // loginGate mirrors interceptor-shaped apps that bounce to a login page: every
    // unauthenticated request is redirected to /login, and the login POST
    // lands on /home — never back on the originally requested URL. The login
    // page auto-submits after a delay, standing in for the human user the
    // generic launcher must not touch while it waits.
    if(loginGate){
      if(url.pathname==='/login'&&req.method==='POST'){
        let body='';for await(const c of req)body+=c; // credentials are accepted as-is
        res.setHeader('Set-Cookie','FIXTURE-SESSION=ok; Path=/');
        res.writeHead(303,{Location:'/home'});return res.end();
      }
      if(!/(?:^|;\s*)FIXTURE-SESSION=ok(?:;|$)/.test(req.headers.cookie??'')){
        if(url.pathname==='/login'){res.setHeader('Content-Type','text/html');return res.end('<html><body><form id="login" method="post" action="/login"><input name="id"><input name="password" type="password"><button type="submit">登录</button></form><script>setTimeout(()=>document.getElementById("login").submit(),1500)</script></body></html>');}
        res.writeHead(302,{Location:'/login'});return res.end();
      }
      if(url.pathname==='/home'){res.setHeader('Content-Type','text/html');return res.end('<html><body><h1>home</h1></body></html>');}
    }
    if(url.pathname==='/api/me')return res.end(JSON.stringify({id:principal}));
    if(url.pathname==='/api/lookup'){reads.push(url.searchParams.get('q'));return res.end(JSON.stringify({data:{teamId:3}}));}
    const match=url.pathname.match(/^\/api\/(projects|tasks)(?:\/(\d+))?$/);
    if(match){const rows=records[match[1]];if(req.method==='POST'){let data='';for await(const c of req)data+=c;const row={id:rows.length+1,...JSON.parse(data)};rows.push(row);if(unknown){res.writeHead(503);return res.end('{}');}if(slow)await new Promise(done=>setTimeout(done,typeof slow==='number'?slow:150));return res.end(JSON.stringify({data:row}));}return res.end(JSON.stringify({data:rows.find(r=>r.id===Number(match[2]))}));}
    res.setHeader('Content-Type','text/html');
    // Server-rendered paginated list (no search endpoint): rows
    // keyed by a rel attribute, the row's own number column padded with nbsp,
    // and the page count rendered in the pagination control's inline script.
    if(url.pathname==='/items'){
      itemReads.push(url.searchParams.get('p')??'1');
      const rows=records.items,per=10,total=Math.max(1,Math.ceil(rows.length/per));
      const number=Math.min(Math.max(1,Number(url.searchParams.get('p')??1)||1),total);
      return res.end(`<html><body><table><tbody>${rows.slice((number-1)*per,number*per).map(r=>`<tr class="rowDetail" rel="${r.id}"><td>&nbsp; &nbsp; &nbsp; ${r.id}</td><td>${r.name}</td></tr>`).join('')}</tbody></table><script>$('#pagination-demo').twbsPagination({totalPages: "${total}"});</script></body></html>`);
    }
    const project=url.pathname==='/projects/new',task=url.pathname==='/tasks/new';
    if(!project&&!task)return res.end('<html><body><h1>Original application page</h1></body></html>');
    const controls=project?'<input id="name" required><input id="quota" type="number"><input id="enabled" type="checkbox"><select id="level"><option>low</option><option>high</option></select><textarea id="tags">[]</textarea>':`<input id="projectId" type="number" value="${Number(url.searchParams.get('projectId')??0)}"><input id="title" required><input id="assignee">`;
    res.end(`<html><body><form id="form">${controls}<button type="submit">Save</button></form><script>
      const form=document.querySelector('form');
      for(const el of form.querySelectorAll('input,select,textarea'))el.__reactProps$fixture={onChange(e){if(el.type==='checkbox')el.checked=e.target.checked;else el.value=e.target.value;}};
      async function submit(e){e.preventDefault();const values=Object.fromEntries([...form.querySelectorAll('input,select,textarea')].map(el=>[el.id,el.id==='tags'?JSON.parse(el.value):el.type==='number'?Number(el.value):el.type==='checkbox'?el.checked:el.value]));${delayedSubmit?'await new Promise(done=>setTimeout(done,150));':''}const r=await fetch('/api/${project?'projects':'tasks'}'+location.search,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(values)});const row=await r.json();if(!r.ok)return;${fullNavigation?'location.href="/saved/"+row.data.id;':'history.pushState({},"","/saved/"+row.data.id);form.remove();'}}
      form.addEventListener('submit',submit);form.__reactProps$fixture={onSubmit:submit};
    </script></body></html>`);
  });
  await new Promise(done=>app.listen(0,'127.0.0.1',done));
  return {origin:`http://127.0.0.1:${app.address().port}`,records,reads,itemReads,setPrincipal(value){principal=value;},async close(){app.closeAllConnections();await new Promise(done=>app.close(done));}};
}
