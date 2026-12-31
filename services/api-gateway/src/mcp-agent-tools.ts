import { randomUUID } from 'node:crypto';
import type { Link } from './mcp-links';
import type { ManualSubagentManager, ManualSubagentParent } from './manual-subagents';

const str={type:'string',minLength:1,maxLength:512};
const body={...str,maxLength:12000};
const target={agentId:str};
const tool=(name:string,description:string,properties:Record<string,unknown>={},required=Object.keys(properties))=>
  ({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}});
export const agentTools=[
  tool('agent_list_models','List CLI models. Choose a catalogId for agent_spawn.',{cli:str},[]),
  tool('agent_spawn','Start a CLI worker for this chat. Default is read-only. Use agent_await for questions and results.',{
    modelCatalogId:str,instruction:body,name:str,role:{type:'string',enum:['builder','researcher','reviewer','qa']},
    accessMode:{type:'string',enum:['read-only','workspace-write']},reasoningLevel:str},['modelCatalogId','instruction']),
  tool('agent_list','List workers in this chat.'),
  tool('agent_status','Get the current state of one worker.',target),
  tool('agent_result','Get the latest output and completion status.',target),
  tool('agent_send_message','Send a follow-up to a worker. Use agent_answer for questions.',{toAgentId:str,content:body}),
  tool('agent_read_messages','Read the coordinator inbox. Set markRead to consume.',{unreadOnly:{type:'boolean'},markRead:{type:'boolean'}},[]),
  tool('agent_await','Wait for worker completion or a question.',{agentId:str,timeoutMs:{type:'integer',minimum:50,maximum:15000}},['agentId']),
  tool('agent_questions','List pending coordinator questions.'),
  tool('agent_escalate','Only when a user decision is necessary, forward a pending question to the desktop user.',{questionId:str}),
  tool('agent_answer','Reply with one array of answers per prompt. Cannot grant permissions.',{questionId:str,answers:{type:'array',items:{type:'array',items:body}}}),
  tool('agent_stop','Stop one worker.',target),
  tool('agent_cleanup','Remove inactive/finished workers from the session roster.',{agentId:str,includeArchived:{type:'boolean'}},[]),
];
type Args=Record<string,unknown>;
function text(value:unknown,max=512) {
  if(typeof value!=='string'||!value.trim()||value.length>max) throw Error('Invalid worker argument.');
  return value.trim();
}
type Owner={context:string;root:string;parent:ManualSubagentParent;manager:ManualSubagentManager};

// Each authenticated chat owns an opaque server-created parent. Never accept paths,
// parent identities, approval credentials or team identifiers from clients.
export class McpTeams {
  private owners=new Map<string,Owner>();
  constructor(private manager:()=>ManualSubagentManager|undefined) {}
  close(chat:string) {
    const owner=this.owners.get(chat);
    if(!owner) return;
    this.owners.delete(chat);
    owner.manager.cleanupParent(owner.parent.agentId,true);
  }
  closeRoot(root:string) {
    for(const [chat,owner] of this.owners) if(owner.root===root) this.close(chat);
  }
  check(current:(chat:string)=>string|undefined) {
    for(const [chat,owner] of this.owners) {
      try { if(current(chat)===owner.context) continue; } catch { /* Deleted chat. */ }
      this.close(chat);
    }
  }
  hasTeam(chat:string,context:string|undefined) {
    const owner=this.owners.get(chat);
    return !!owner && owner.context===context;
  }
  desktopTeam(chat:string,context:string|undefined) {
    const owner=this.owners.get(chat);
    if(!owner || owner.context!==context) throw Error('Worker session expired.');
    return {manager:owner.manager,parent:owner.parent};
  }
  pending(chat:string,context?:string) {
    const owner=this.owners.get(chat);
    return owner && owner.context===context ? owner.manager.exchange.questions(owner.parent.agentId,true) : [];
  }
  answer(chat:string,context:string|undefined,id:string,answers:unknown) {
    const owner=this.owners.get(chat);
    if(!owner || owner.context!==context) throw Error('Worker session expired.');
    return owner.manager.exchange.answer(owner.parent.agentId,id,answers,true);
  }
  async run(link:Link,context:string|undefined,name:string,a:Args,signal:AbortSignal) {
    if(link.kind==='worker'||link.access!=='delegate'||!context) throw Error('Delegation unavailable.');
    signal.throwIfAborted();
    const manager=this.manager();
    if(!manager) throw Error('CLI worker manager unavailable.');
    const schema=agentTools.find(t=>t.name===name)?.inputSchema;
    if(!schema || Object.keys(a).some(k=>!Object.hasOwn(schema.properties,k))) throw Error('Unsupported worker argument.');
    let owner=this.owners.get(link.id);
    if(!owner || owner.context!==context) {
      this.close(link.id);
      const parent:ManualSubagentParent={agentId:'external-'+randomUUID(),cwd:link.cwd,workspaceId:link.workspaceId,
        name:link.title,runtimeType:'external_mcp',policyRevision:1,maxAccessMode:'workspace-write',allowDelegation:true};
      owner={parent,context,root:link.rootId,manager};
      this.owners.set(link.id,owner);
    }
    const {parent}=owner;
    const id=parent.agentId;
    switch(name) {
      case 'agent_list_models': return manager.listAvailableModels({cli:a.cli});
      case 'agent_spawn': {
        const role=text(a.role??'researcher');
        const accessMode=text(a.accessMode??'read-only');
        if(!['researcher','reviewer','qa','builder'].includes(role) ||
          !['read-only','workspace-write'].includes(accessMode) ||
          (accessMode==='workspace-write' && role!=='builder')) throw Error('Invalid worker access.');
        const result=await manager.spawn(parent,{role,accessMode,instruction:text(a.instruction,12000),
          modelCatalogId:text(a.modelCatalogId),name:a.name,reasoningLevel:a.reasoningLevel});
        if(signal.aborted || this.owners.get(link.id)!==owner) {
          manager.stop(id,{agentId:result.id});
          throw Error('Worker session expired.');
        }
        return result;
      }
      case 'agent_list': return manager.list(id);
      case 'agent_status': case 'agent_result': {
        const agentId=text(a.agentId);
        const worker=(manager.list(id).subagents as Args[]).find(w=>w.id===agentId);
        if(!worker) throw Error('Unknown worker.');
        return worker;
      }
      case 'agent_await': return manager.awaitSubagents(id,{agentId:text(a.agentId),timeoutMs:Math.min(15000,Number(a.timeoutMs)||5000)});
      case 'agent_read_messages': return manager.readMessages(id,{unreadOnly:a.unreadOnly!==false,markRead:a.markRead===true});
      case 'agent_send_message': return manager.sendMessage(parent,{toAgentId:text(a.toAgentId),content:text(a.content,12000)});
      case 'agent_questions': return manager.exchange.questions(id,false);
      case 'agent_escalate': return manager.exchange.escalate(id,text(a.questionId));
      case 'agent_answer':
        if(!Array.isArray(a.answers)) throw Error('Answers required.');
        return manager.exchange.answer(id,text(a.questionId),a.answers);
      case 'agent_stop': return manager.stop(id,{agentId:text(a.agentId)});
      case 'agent_cleanup': return manager.cleanup(id,{
        ...(a.agentId !== undefined ? {agentId:text(a.agentId)} : {}),
        ...(typeof a.includeArchived === 'boolean' ? {includeArchived:a.includeArchived} : {}),
      });
      default: throw Error('Unknown worker tool.');
    }
  }
}
