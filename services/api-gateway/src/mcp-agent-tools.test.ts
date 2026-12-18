import test from 'node:test';
import assert from 'node:assert/strict';
import { McpTeams } from './mcp-agent-tools';
import { WorkerExchange } from './worker-exchange';
import type { Link } from './mcp-links';
import type { ManualSubagentManager, ManualSubagentParent } from './manual-subagents';

test('scoped worker parent is server-owned and revoked with its authenticated connection',async()=>{
  const link:Link={kind:'orchestrator',access:'delegate',id:'chat',rootId:'root',workspaceId:'ws',title:'Web',cwd:'/repo',mode:'remote'};
  const exchange=new WorkerExchange();
  let owner='';
  let token='';
  const manager={
    exchange,
    spawn:async(parent:ManualSubagentParent,args:Record<string,unknown>)=>{
      owner=parent.agentId;
      assert.equal(parent.cwd,link.cwd);
      assert.equal(args.accessMode,'read-only');
      token=exchange.open(owner,'worker','Researcher',()=>{});
      return {id:'worker'};
    },
    cleanupParent:(id:string)=>{if(id===owner) exchange.close(token);},
  } as unknown as ManualSubagentManager;
  const teams=new McpTeams(()=>manager);
  const run=(target:Link,name:string,args:Record<string,unknown>)=>teams.run(target,'scope',name,args,new AbortController().signal);
  const request={instruction:'research',modelCatalogId:'model'};
  await assert.rejects(run({...link,access:'build'},'agent_spawn',request));
  await assert.rejects(run(link,'agent_spawn',{...request,cwd:'/tmp'}));
  await assert.rejects(run(link,'agent_spawn',{...request,accessMode:'workspace-write'}));
  await run(link,'agent_spawn',request);
  await exchange.call(token,'agent_ask',{question:'which branch?'});
  assert.deepEqual(teams.pending('chat','scope'),[]);
  const [q]=await run(link,'agent_questions',{}) as {questionId:string}[];
  const answer={questionId:q.questionId,answers:[['main']]};
  await assert.rejects(run({...link,id:'other'},'agent_answer',answer));
  await run(link,'agent_answer',answer);
  assert.deepEqual(await exchange.call(token,'agent_wait_answer',{questionId:q.questionId}),{status:'answered',answers:answer.answers});
  await exchange.call(token,'agent_request_input',{question:'which target?'});
  const [next]=exchange.questions(owner);
  const ref={questionId:next.questionId};
  await assert.rejects(teams.answer('chat','scope',ref.questionId,[['early']]));
  await assert.rejects(run({...link,id:'other'},'agent_escalate',ref));
  await run(link,'agent_escalate',ref);
  assert.equal(teams.pending('chat','scope')[0].questionId,ref.questionId);
  await assert.rejects(run(link,'agent_answer',{...ref,answers:[['late']]}));
  await teams.answer('chat','scope',ref.questionId,[['web']]);
  assert.deepEqual(await exchange.call(token,'agent_wait_answer',ref),{status:'answered',answers:[['web']]});
  teams.check(()=> 'newAuth');
  await assert.rejects(exchange.call(token,'agent_list',{}));
});
