import { randomUUID } from 'node:crypto';
import { redactSensitiveString } from '@atris-agent-code/event-bus';

export type Prompt = {
  question:string; header?:string; options:{label:string;description:string}[];
  multiple?:boolean; custom?:boolean;
};
type Answer = string[][] | null;
type Question = {
  questionId:string; taskId:string; agentId:string; agentName:string; questions:Prompt[];
  kind:string; blocking:boolean; createdAt:string;
};
type Channel = {
  expiresAt:number; windowStart:number; calls:number;
  parent:string; taskId:string; agentId:string; name:string; notify:(body:string)=>void;
  messages:{from:string;content:string}[];
  requests:Map<string,{view:Question; submit?:(answer:Answer)=>Promise<void>; busy:boolean; answer?:Answer}>;
};

const text = (value:unknown, max=4000) => {
  if(typeof value!=='string'||!value.trim()||value.length>max) throw Error('Invalid message.');
  return redactSensitiveString(value.trim());
};
const str={type:'string',minLength:1,maxLength:4000};
const tool=(name:string,description:string,properties:Record<string,unknown>,required=Object.keys(properties))=>
  ({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
export const workerCommunicationTools=[
  tool('agent_ask','Ask your coordinator. Keep the questionId and use agent_wait_answer. Finish independent work while waiting.',{
    question:str,options:{type:'array',items:str,maxItems:12},blocking:{type:'boolean'}},['question']),
  tool('agent_clarify','Ask for clarification about the current assignment.',{question:str}),
  tool('agent_report_blocker','Report a blocker and request a decision.',{question:str}),
  tool('agent_request_input','Request a decision from your coordinator. Only the coordinator may involve the user.',{question:str}),
  tool('agent_wait_answer','Read an answer, or wait up to 15 seconds. Pending is not permission to proceed.',{
    questionId:str,timeoutMs:{type:'integer',minimum:0,maximum:15000}},['questionId']),
  tool('agent_send_message','Send a message to the coordinator or an active sibling in this team.',{toAgentId:str,content:str}),
  tool('agent_list','List active teammates.',{}),
  tool('agent_read_messages','Read and consume your incoming team messages.',{}),
];

// Never persist live capabilities or let an answer cross a turn, team or provider session.
export class WorkerExchange {
  private channels=new Map<string,Channel>();
  open(parent:string,agentId:string,name:string,notify:Channel['notify'],taskId=agentId,expiresAt=Infinity) {
    const token='aw.'+randomUUID();
    this.channels.set(token,{parent,taskId,agentId,name,notify,expiresAt,windowStart:Date.now(),calls:0,messages:[],requests:new Map()});
    return token;
  }
  close(token:string) { this.channels.delete(token); }
  dismissNative(token:string,id:string) {
    const requests=this.channels.get(token)?.requests;
    if(requests?.get(id)?.submit) requests.delete(id);
  }
  private prune() {
    const now=Date.now();
    for(const [key,c] of this.channels) if(c.expiresAt<=now) this.close(key);
  }
  private get(token:string) {
    this.prune();
    const channel=this.channels.get(token);
    if(!channel) throw Error('Worker session expired.');
    return channel;
  }
  questions(parent:string, user=false) {
    this.prune();
    return [...this.channels.values()].filter(c=>c.parent===parent).flatMap(c=>
      [...c.requests.values()].filter(r=>r.answer===undefined && (user === (r.view.kind==='user'))).map(r=>r.view));
  }
  ask(token:string,questions:Prompt[],kind:string,blocking:boolean,submit?:(answer:Answer)=>Promise<void>) {
    const c=this.get(token);
    if(!questions.length) throw Error('No questions supplied.');
    // Reserve capacity for a provider prompt even when the MCP backlog is full.
    if(!submit && c.requests.size>=64) {
      const previous=[...c.requests].find(([,r])=>r.answer!==undefined);
      if(!previous) throw Error('Question limit reached.');
      c.requests.delete(previous[0]);
    }
    const questionId=randomUUID();
    const view={questionId,taskId:c.taskId,agentId:c.agentId,agentName:c.name,kind,blocking,createdAt:new Date().toISOString(),
      questions:questions.map(q=>({...q,question:redactSensitiveString(q.question),options:q.options.map(o=>({
        label:redactSensitiveString(o.label),description:redactSensitiveString(o.description || '')}))}))};
    c.requests.set(questionId,{view,submit,busy:false});
    c.notify('['+kind+'] '+view.questions.map(q=>q.question).join(' | '));
    return {questionId,status:'pending'};
  }
  escalate(parent:string,id:string) {
    this.prune();
    for(const c of this.channels.values()) {
      if(c.parent!==parent) continue;
      const r=c.requests.get(id);
      if(!r || r.busy || r.answer!==undefined || r.view.kind==='user') continue;
      r.view.kind='user';
      return {questionId:id,status:'escalated'};
    }
    throw Error('Question expired, already handled or unavailable.');
  }
  async answer(parent:string,id:string,value:unknown,user=false) {
    this.prune();
    for(const c of this.channels.values()) {
      if(c.parent!==parent) continue;
      const r=c.requests.get(id);
      if(!r || r.answer!==undefined || r.busy || user !== (r.view.kind==='user')) continue;
      if(value!==null && (!Array.isArray(value)||value.length!==r.view.questions.length)) throw Error('Missing answers.');
      const answers=value===null?null:r.view.questions.map((q,i)=>{
        const row=value[i];
        if(!Array.isArray(row)||!row.length||row.length>12||(!q.multiple&&row.length!==1)) throw Error('Invalid selection.');
        const result=row.map(v=>text(v));
        if(new Set(result).size!==result.length || (q.custom===false && result.some(v=>!q.options.some(o=>o.label===v)))) throw Error('Invalid option.');
        return result;
      });
      r.busy=true;
      try {
        await r.submit?.(answers);
        r.answer=answers;
        if(r.submit) c.requests.delete(id);
        return {questionId:id,status:answers===null?'cancelled':'answered'};
      } finally { r.busy=false; }
    }
    throw Error('Question expired, already handled or unavailable.');
  }
  pendingFor(token:string) {
    return [...this.get(token).requests.values()].filter(r=>r.answer===undefined).map(r=>r.view);
  }
  async call(token:string,tool:string,a:Record<string,unknown>) {
    const c=this.get(token);
    if(Date.now()-c.windowStart>=60000) { c.windowStart=Date.now(); c.calls=0; }
    if(++c.calls>240) throw Error('Worker request limit reached.');
    const team=()=>[...this.channels.values()].filter(m=>m.parent===c.parent);
    switch(tool) {
      case 'integration_list': return {replaceBaseTools:true,tools:workerCommunicationTools};
      case 'agent_list': return team().map(m=>({agentId:m.agentId,name:m.name}));
      case 'agent_read_messages': return c.messages.splice(0);
      case 'agent_send_message': {
        const content=text(a.content);
        if(a.toAgentId==='coordinator') c.notify('[message] '+content);
        else {
          const peer=team().find(m=>m.agentId===a.toAgentId);
          if(!peer || peer===c || peer.messages.length>=64) throw Error('Peer unavailable.');
          peer.messages.push({from:c.agentId,content});
        }
        return {sent:true};
      }
      case 'agent_request_input': case 'agent_report_blocker': case 'agent_clarify': case 'agent_ask': {
        const options=a.options??[];
        if(!Array.isArray(options)||options.length>12) throw Error('Invalid options.');
        return this.ask(token,[{question:text(a.question),options:options.map(label=>({label:text(label,256),description:''}))}],
          tool==='agent_request_input'?'input':tool==='agent_report_blocker'?'blocker':'question',a.blocking!==false);
      }
      case 'agent_wait_answer': {
        const req=c.requests.get(text(a.questionId,100));
        if(!req||req.submit) throw Error('Unknown question.');
        const ms=a.timeoutMs??10000;
        if(typeof ms!=='number'||!Number.isInteger(ms)||ms<0||ms>15000) throw Error('Invalid timeout.');
        const end=Date.now()+ms;
        while(req.answer===undefined && Date.now()<end) {
          await new Promise(resolve=>setTimeout(resolve,Math.min(150,end-Date.now())));
          this.get(token);
        }
        return req.answer===undefined ? {status:'pending'} : {status:req.answer===null?'cancelled':'answered',answers:req.answer};
      }
      default: throw Error('Worker tool unavailable.');
    }
  }
}
