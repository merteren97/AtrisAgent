import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerExchange } from './worker-exchange';

test('worker answers are correlated, single-use and isolated from approvals and other teams',async()=>{
  const hub=new WorkerExchange();
  const updates:string[]=[];
  const one=hub.open('team','a','Builder',s=>updates.push(s));
  const peer=hub.open('team','b','Reviewer',()=>{});
  const other=hub.open('elsewhere','c','Other',()=>{});
  await assert.rejects(hub.call(one,'agent_spawn',{}));
  await assert.rejects(hub.call(one,'approve',{}));
  await hub.call(one,'agent_send_message',{toAgentId:'b',content:'Ready for review',from:'admin'});
  assert.deepEqual(await hub.call(peer,'agent_read_messages',{}),[{from:'a',content:'Ready for review'}]);
  await assert.rejects(hub.call(other,'agent_send_message',{toAgentId:'b',content:'wrong team'}));
  await hub.call(one,'agent_ask',{question:'Which branch?',options:['main','dev']});
  const [q]=hub.questions('team');
  assert.match(updates[0],/branch/);
  const query={questionId:q.questionId,timeoutMs:0};
  assert.deepEqual(await hub.call(one,'agent_wait_answer',query),{status:'pending'});
  await assert.rejects(hub.call(peer,'agent_wait_answer',query));
  await assert.rejects(hub.answer('elsewhere',q.questionId,[['dev']]));
  const pending=hub.call(one,'agent_wait_answer',{...query,timeoutMs:1000});
  await hub.answer('team',q.questionId,[['main']]);
  assert.deepEqual(await pending,{status:'answered',answers:[['main']]});
  await assert.rejects(hub.answer('team',q.questionId,[['dev']]));
  hub.close(one);
  await assert.rejects(hub.call(one,'agent_list',{}));
});

test('only user can resolve escalations; turn closure invalidates pending questions',async()=>{
  const hub=new WorkerExchange();
  const token=hub.open('team','worker','test',()=>{});
  await hub.call(token,'agent_report_blocker',{question:'blocked'});
  const [q]=hub.questions('team');
  assert.deepEqual(hub.questions('team',true),[]);
  await assert.rejects(hub.answer('team',q.questionId,null,true));
  await assert.rejects(hub.call(token,'agent_escalate',{questionId:q.questionId}));
  assert.throws(()=>hub.escalate('other',q.questionId));
  hub.escalate('team',q.questionId);
  assert.throws(()=>hub.escalate('team',q.questionId));
  assert.equal(hub.questions('team',true)[0].questionId,q.questionId);
  assert.equal(hub.questions('team',false).length,0);
  await assert.rejects(hub.answer('team',q.questionId,[['go']]));
  await hub.answer('team',q.questionId,null,true);
  assert.deepEqual(await hub.call(token,'agent_wait_answer',{questionId:q.questionId}),{status:'cancelled',answers:null});
  await hub.call(token,'agent_request_input',{question:'new'});
  const [next]=hub.questions('team');
  hub.close(token);
  await assert.rejects(hub.answer('team',next.questionId,[['go']],true));
});

test('expired channels cannot receive answers and flooding stays isolated',async()=>{
  const hub=new WorkerExchange();
  const token=hub.open('team','w','worker',()=>{},'t',Date.now()-1);
  await assert.rejects(hub.call(token,'agent_list',{}),/expired/);
  const busy=hub.open('team','b','busy',()=>{});
  for(let i=0;i<240;i++) await hub.call(busy,'agent_list',{});
  await assert.rejects(hub.call(busy,'agent_list',{}),/limit/);
  const peer=hub.open('team','p','peer',()=>{});
  assert.deepEqual(await hub.call(peer,'agent_read_messages',{}),[]);
});

test('native question validates exact choices, retains failed deliveries and blocks duplicate responses',async()=>{
  const hub=new WorkerExchange();
  const token=hub.open('team','worker','test',()=>{});
  let calls=0;
  const q=hub.ask(token,[{question:'Pick',custom:false,options:[{label:'yes',description:''}]}],'question',true,async()=>{
    if(++calls===1) throw Error('offline');
  });
  await assert.rejects(hub.answer('team',q.questionId,[['no']]));
  await assert.rejects(hub.answer('team',q.questionId,[['yes']]),/offline/);
  const outcomes=await Promise.allSettled([hub.answer('team',q.questionId,[['yes']]),hub.answer('team',q.questionId,[['yes']])]);
  assert.deepEqual(outcomes.map(o=>o.status),['fulfilled','rejected']);
  assert.equal(calls,2);
});
