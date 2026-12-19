import type { Application,Request,Response } from 'express';
import type { ManualSubagentManager,ManualSubagentParent } from './manual-subagents';
import { sanitizeWorkerApproval, sanitizeSnapshotSwarm, sanitizeBoardResponse, sendPaginatedChatSnapshot } from './manual-conversations';

function fail(message:string,status:number):never { throw Object.assign(Error(message),{status}); }
function required(value:unknown,name:string,max=512) {
  if(typeof value!=='string'||!value.trim()||value.length>max) return fail('Invalid '+name,400);
  return value.trim();
}

// Mounted on the authenticated desktop API only. Resolve ownership from the server's
// conversation or active MCP connection on every request, never from a worker ID.
export function installWorkerTeamRoutes(app:Application, thread:string, resolve:(req:Request)=>{
  parent:ManualSubagentParent;manager:ManualSubagentManager;
}) {
  const route=(handler:(req:Request,res:Response,team:{manager:ManualSubagentManager;parent:ManualSubagentParent;id:string})=>unknown)=>
    async(req:Request,res:Response)=>{
      res.setHeader('Cache-Control','no-store');
      try {
        const {parent,manager}=resolve(req);
        await handler(req,res,{parent,manager,id:parent.agentId});
      } catch(error) {
        const status=(error as {status?:number}).status;
        res.status(status===404?404:status===403?403:400).json({error:'Worker request unavailable or expired.'});
      }
    };
  app.get(thread+'/swarm',route((req,res,team)=>{
    const {manager,parent,id}=team;
    const swarm=manager.readSwarmState({...parent,id});
    return res.json({swarm:swarm?sanitizeSnapshotSwarm(swarm):null,questions:manager.exchange.questions(id,true),approvals:manager.listPendingApprovals(id).map(sanitizeWorkerApproval)});
  }));
  app.get(thread+'/swarm/board',route((req,res,team)=>{
    const {manager,id}=team;
    return res.json(sanitizeBoardResponse(manager.readSwarmBoard(id,{beforeSeq:Number(req.query.beforeSeq)||undefined,limit:50})));
  }));
  app.post(thread+'/subagents/questions/:questionId',route(async(req,res,team)=>{
    const {manager,id}=team;
    res.json(await manager.exchange.answer(id,required(req.params.questionId,'question'),req.body?.answers,true));
  }));
  app.post(thread+'/subagents/approvals/:approvalId/decide',route(async(req,res,team)=>{
    const {manager,id,parent}=team;
    const approvalId=required(req.params.approvalId,'approval');
    const {decision,binding}=req.body || {};
    if(decision!=='approved' && decision!=='rejected') return fail('Invalid decision.',400);
    if(!binding || binding.parentAgentId!==id || binding.workspaceId!==parent.workspaceId ||
       binding.approvalId!==approvalId || (decision==='approved' &&
        (parent.maxAccessMode==='read-only' || binding.policyRevision!==parent.policyRevision)))
      return fail('Worker approval unavailable.',403);
    res.json(sanitizeWorkerApproval(await manager.decideWorkerApproval(id,approvalId,decision,binding)));
  }));
  const worker=thread+'/subagents/:workerId';
  app.get(worker+'/messages',route((req,res,team)=>{
    const {manager,id}=team;
    const transcript=manager.readSubagentTranscript(id,required(req.params.workerId,'worker'));
    if(!transcript) return fail('Unknown worker.',404);
    const {messages,...metadata}=transcript;
    const {anchor,older,known}=req.query;
    return sendPaginatedChatSnapshot(res,{supported:true,...metadata},messages,{
      anchor:typeof anchor==='string'?anchor:undefined,older:older==='1',known:typeof known==='string'?known:undefined,
    });
  }));
  app.post(worker+'/messages',route(async(req,res,team)=>{
    const {manager,parent}=team;
    res.json(await manager.sendUserMessage(parent,required(req.params.workerId,'worker'),required(req.body?.content,'message',20000)));
  }));
  app.post(worker+'/stop',route(async(req,res,team)=>{
    const {manager,id}=team;
    const workerId=required(req.params.workerId,'worker');
    res.json(req.body?.archive===true?manager.archiveSubagent(id,workerId):await manager.stopSubagent(id,workerId));
  }));
}
