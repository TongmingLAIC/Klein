import {randomUUID} from 'node:crypto';
import {mkdir,readdir,readFile,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';

// File-backed task store for the A2A host. One JSON file per task under
// dataDir/tasks; writes go through a temp file + rename so a crash never
// leaves a half-written task. Working tasks orphaned by a host restart are
// recovered as failed(host_restarted) on load — a dispatched browser session
// cannot be re-attached after its supervising child is gone.

export class TaskStore{
  constructor(directory){
    this.directory=directory;
    this.tasks=new Map();
    this.chains=new Map();
  }
  async load(){
    await mkdir(this.directory,{recursive:true});
    let recovered=0;
    for(const entry of await readdir(this.directory).catch(()=>[])){
      if(!entry.endsWith('.json'))continue;
      try{
        const task=JSON.parse(await readFile(join(this.directory,entry),'utf8'));
        this.tasks.set(task.id,task);
        if(task.state==='working'){
          task.state='failed';task.phase='failed';
          task.error={code:'host_restarted',message:'A2A Host 重启，任务监督中断。请核实页面实际状态后重新发起；不要假设已成功。'};
          await this.persist(task);recovered++;
        }
      }catch{/* unreadable task files are left in place, never rethrown */}
    }
    return recovered;
  }
  create({graph,query,params,contextId,messageId}){
    const task={
      id:`t-${randomUUID()}`,contextId,messageId,graph,
      query:query??null,params:params??{},
      state:'working',phase:'waiting_browser',
      created_at:new Date().toISOString(),
      error:null,evidence:null,prefill:null,targetUrl:null,deferredFields:[],openFields:[],note:null,artifact:null
    };
    task.updated_at=task.created_at;
    this.tasks.set(task.id,task);
    void this.persist(task);
    return task;
  }
  get(id){return this.tasks.get(id)??null}
  getByMessage(messageId){return [...this.tasks.values()].find(t=>t.messageId===messageId)??null}
  active(){return [...this.tasks.values()].find(t=>t.state==='working')??null}
  async update(task,patch){
    Object.assign(task,patch);
    task.updated_at=new Date().toISOString();
    await this.persist(task);
    return task;
  }
  // Updates can arrive from the child-event handler and RPC replies
  // concurrently; serialize writes per task so temp files never race.
  persist(task){
    const write=async()=>{
      await mkdir(this.directory,{recursive:true});
      const temp=join(this.directory,`${task.id}.${randomUUID()}.tmp`);
      await writeFile(temp,JSON.stringify(task,null,2),'utf8');
      await rename(temp,join(this.directory,`${task.id}.json`));
    };
    const next=(this.chains.get(task.id)??Promise.resolve()).then(write,write);
    this.chains.set(task.id,next.catch(()=>{}));
    return next;
  }
}

// A2A 1.0 task shape. The workflowRuntime extension carries the phase
// machine and evidence pointer the plugin renders for the chat side.
export function a2aTask(task){
  return {
    id:task.id,
    contextId:task.contextId,
    status:{
      state:taskState(task),
      timestamp:task.updated_at,
      ...(task.note||task.error?{message:{role:'agent',parts:[{kind:'text',text:[task.error?`${task.error.code??''} ${task.error.message??''}`:'',task.note].filter(Boolean).join('\n')}].filter(p=>p.text)}}:{})
    },
    ...(task.artifact?{artifacts:[task.artifact]}:[]),
    extensions:{
      workflowRuntime:{
        graph:task.graph,
        phase:task.phase,
        ...(task.evidence?{evidence:task.evidence}:{}),
        ...(task.targetUrl?{targetUrl:task.targetUrl}:{}),
        ...(task.deferredFields?.length?{deferred:task.deferredFields.map(f=>f.name)}:{}),
        ...(task.openFields?.length?{open:task.openFields.map(f=>f.name)}:{}),
        ...(task.prefill!==null&&task.prefill!==undefined?{prefill:task.prefill}:{}),
        ...(task.error?{error:task.error}:{})
      }
    }
  };
}

function taskState(task){
  if(task.state==='completed')return 'TASK_STATE_COMPLETED';
  if(task.state==='failed')return 'TASK_STATE_FAILED';
  if(task.state==='rejected')return 'TASK_STATE_REJECTED';
  return 'TASK_STATE_WORKING';
}

export function buildArtifact({graph,summary,evidence,view}){
  return {
    artifactId:'result',
    parts:[
      {kind:'text',text:summary},
      ...(view?[{kind:'data',data:{
        nodes:view.nodes,
        outputs:view.outputs,
        ...(view.handoff?{handoff:view.handoff}:{})
      }}]:[])
    ],
    ...(evidence?{metadata:{evidence_directory:evidence}}:{})
  };
}
