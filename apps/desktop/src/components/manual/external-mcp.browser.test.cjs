// Run directly with Node.js. The MCP API is simulated, never exposed.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/mcp-shared-check');
async function run() {
  fs.mkdirSync(output,{recursive:true});
  const { createServer } = await import('vite');
  const vite = await createServer({root,server:{host:'127.0.0.1',port:15243,strictPort:false,hmr:false,watch:null}});
  await vite.listen();
  const origin = 'http://127.0.0.1:'+vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error=>{await vite.close();throw error;});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900},permissions:['clipboard-read','clipboard-write','local-network-access']});
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e=>{console.error(e);errors.push(e.message)});
    page.on('console',msg=>{if(msg.type()==='error'){console.error(msg.text());errors.push(msg.text())}});
    await page.route(origin+'/mcp-preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html><head><link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import R from '/@react-refresh'; R.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
    </script></head><body><main style="display:flex;height:100vh" id="fixture"></main></body></html>`}));
    let chat, data={status:'stopped',connected:false,messages:[],jobs:[]};
    const root={id:'source',rootId:'source',workspaceId:'fixture',title:'Gemini Web',kind:'manual',mode:'remote',status:'ready',connected:true};
    const connections=[root,{...root,id:'plan',title:'Authentication review',kind:'planning'},{...root,id:'worker',title:'Code review',kind:'worker',assigned:true}];
    await page.route(origin+'/api/**',async r=>{
      if(r.request().url().includes('/assets?')) {
        assert.equal(r.request().headers()['content-type'],'application/octet-stream');
        assert.equal(new URL(r.request().url()).searchParams.get('mimeType'),'image/png');
        return r.fulfill({status:201,json:{path:'assets/ship 1.png'}});
      }
      const req=r.request(), body=req.postDataJSON()||{};
      if(req.url().includes('/api/mcp/connections')) {
        if(req.method()==='GET') return r.fulfill({json:connections});
        const linked={...body,id:body.rootId?'linked':'new-root',rootId:body.rootId||'new-root'};
        if (!body.rootId) {
          data.status='ready';
          data.access=body.access;
          data.url='https://demo-river.trycloudflare.com/mcp';
        }
        connections.push(linked);
        chat={...linked,mcpMode:linked.mode,mcpAccess:linked.access,createdAt:new Date().toISOString(),agents:[]};
        return r.fulfill({json:linked,status:201});
      }
      if(req.url().includes('/manual/conversations?')) return r.fulfill({json:[chat]});
      if(req.url().includes('/integrations/')) return r.fulfill({json:{connections:{},connection:null,connected:false}});
      if(req.url().endsWith('/manual/conversations')) {
        chat={...body,agents:[],createdAt:new Date().toISOString()};
        return r.fulfill({json:chat});
      }
      if(req.url().endsWith('/mcp')) {
        if(body.action==='start'||body.action==='regenerate') {
          data.status='ready';data.access=chat.mcpAccess;
          data.changed=body.action==='regenerate';
          data.url='https://'+(data.changed?'replacement':'demo-river')+'.trycloudflare.com/mcp';
        }
        if(body.action==='stop') {data.status='stopped';delete data.url;}
        if(body.action==='send') data.messages.push({seq:1,author:'user',body:body.text,sent:Date.now(),delivered:0});
        if(body.action==='answerWorker') {
          assert.equal(body.id,'question-1');
          assert.deepEqual(body.answers,[['main'],['Use the existing store']]);
          data.workerQuestions=[];
        }
        if(body.action==='allowReads'){
          assert.equal(body.context,'test');
          if(body.session) data.readSession=true;
          for(const id of body.ids) {
            const job=data.jobs.find(j=>j.id===id);
            assert(job.readEligible);
            job.state='completed';
          }
        }
        if(body.action==='allowAll'){
          assert.equal(body.context,'test');
          data.allSession=true;
          data.readSession=true;
          for(const id of body.ids) {
            const job=data.jobs.find(j=>j.id===id);
            assert(job && job.currentContext);
            job.state='completed';
          }
        }
        if(body.action==='allowEdits'){
          assert.deepEqual(body.ids,[]);
          assert.equal(body.context,'test');
          data.editSession=true;
          data.readSession=true;
        }
        if(body.action==='revokeReads'){
          data.editSession=false;
          data.readSession=false;
          data.allSession=false;
        }
        if(body.action==='decide') data.jobs[0].state=body.allow?'completed':'denied';
        return r.fulfill({json:data});
      }
      return r.fulfill({json:[]});
    });
    await page.goto(origin+'/mcp-preview',{waitUntil:'domcontentloaded'});
    await page.evaluate(async origin=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualWorkspace}=await import('/src/components/manual/manual-workspace.tsx');
      const {useWorkspaceStore}=await import('/src/stores/workspace-store.ts');
      const {useManualStore}=await import('/src/stores/manual-store.ts');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      useWorkspaceStore.setState({activeWorkspaceId:'fixture'});
      useManualStore.setState({mode:'manual',creating:false});
      const app=(client.default||client).createRoot(document.getElementById('fixture'));
      app.render(React.createElement(ManualWorkspace));
      window.openPlanFixture=async()=>{
        const {usePlanningStore}=await import('/src/stores/planning-store.ts');
        const agent={id:'agent',conversationId:'manual-plan',name:'Plan execution',catalogId:'codex:model',
          model:'GPT',runtimeType:'codex',cwd:'/workspace',providerSessionId:'preview',accountProfileId:'test'};
        const conversation={id:'manual-plan',workspaceId:'fixture',title:'Plan',agents:[agent]};
        useManualStore.setState({creating:false,conversations:{fixture:[conversation]},drafts:{}});
        useManualStore.getState().select(conversation);
        app.render(React.createElement(ManualWorkspace));
        window.linkPlan=()=>usePlanningStore.getState().rememberSource('manual','manual-plan',{
          workspaceId:'fixture',snapshotPath:'/workspace/saved plan',planId:'plan',executionId:'run',
        });
        window.planDraft=()=>useManualStore.getState().drafts.agent || '';
      };
      window.openMcpCatalog=async()=>{
        const {IntegrationsView}=await import('/src/components/integrations/IntegrationsView.tsx');
        app.render(React.createElement(IntegrationsView));
      };
      window.reopenSetup=()=>useManualStore.setState({creating:true});
    },origin);
    const button=name=>page.getByRole('button',{name,exact:true});
    async function shot(file) {
      await page.evaluate(()=>document.fonts.ready);
      const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('section,form,fieldset,header,article')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.tagName));
      assert.deepEqual(overflow,[]);
      await page.screenshot({path:path.join(output,file+'.png')});
    }
    await button('New manual conversation').click({timeout:15000});
    await page.getByRole('radio',{name:'External MCP',exact:true}).check({timeout:15000}).catch(async e=>{console.log((await page.locator('body').innerText()).slice(0,450));throw e});
    await page.getByLabel('Quick Tunnel',{exact:true}).check();
    await page.getByLabel('Workspace access').selectOption('build');
    await shot('setup');
    await button('Create & connect').click();
    await button('Copy URL').waitFor();
    assert.equal(chat.mcpMode,'remote');assert.equal(chat.mcpAccess,'build');
    await page.evaluate(()=>document.documentElement.classList.add('dark'));
    await page.setViewportSize({width:1024,height:720});
    await button('Copy URL').click();
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),data.url);
    await page.getByLabel('Message external agent').fill('Review the login flow and run the tests.');
    await page.keyboard.press('Enter');
    await page.getByText('Waiting for agent',{exact:false}).first().waitFor();
    await shot('session');
    await button('Regenerate URL').click();
    await button('Disconnect & replace').click();
    await page.getByText(/Reconnect the client/).waitFor();
    await page.setViewportSize({width:720,height:600});
    await shot('compact');
    data.connected=true;
    data.client='Example MCP client';
    data.messages[0].delivered=1;
    data.messages.push({seq:2,author:'agent',body:'I’m ready to check the login flow. Please review the test command.',sent:Date.now()});
    data.readContext='test';
    data.jobs=Array.from({length:29},(_,i)=>({id:'j'+i,afterSeq:1,state:'completed',
      name:i<23?'workspace_list_files':i<28?'workspace_read_file':'plan_list',path:'docs',result:'done'}));
    const summary=page.locator('details[data-mcp-activity] > summary').filter({hasText:'29 actions'});
    await summary.waitFor();
    assert((await summary.boundingBox()).height<=40);
    await shot('grouped');
    Object.assign(data,{kind:'planning',workspaceId:'fixture',planId:'plan'});
    await page.setViewportSize({width:440,height:620});
    await button('Attach images to this plan').waitFor();
    await page.locator('section[aria-label="External MCP chat"] input[type=file]').setInputFiles({
      name:'ship.png',mimeType:'image/png',buffer:Buffer.from('iVBORw0KGgo=', 'base64')
    });
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="Message external agent"]')?.value==='![](assets/ship%201.png)');
    await shot('planning-attachment');
    data.workerQuestions=[{questionId:'question-1',agentName:'Backend',questions:[
      {question:'Which branch?',custom:false,options:[{label:'main'},{label:'develop'}]},
      {question:'Where should we store sessions?',options:[]}
    ]}];
    await page.getByText('Which branch?',{exact:true}).waitFor();
    await page.getByRole('radio',{name:'main',exact:true}).check();
    await page.getByLabel('Where should we store sessions?',{exact:true}).fill('Use the existing store');
    await shot('worker-questions');
    await button('Reply').click();
    await page.getByText('Which branch?',{exact:true}).waitFor({state:'hidden'});
    await page.getByLabel('Message external agent').fill('');
    data.kind='manual';
    await page.setViewportSize({width:720,height:600});
    await summary.click();
    assert.equal(await page.locator('details[data-mcp-activity][open] details').count(),29);
    await summary.click();
    assert((await page.locator('section[aria-label="External MCP chat"] > header').boundingBox()).height<=40);
    await button('Details').click();
    await page.getByText('Gemini permissions',{exact:true}).click();
    await page.getByText(/In Gemini, open/).waitFor();
    await button('Hide details').click();
    data.jobs=Array.from({length:4},(_,i)=>({id:'r'+i,afterSeq:2,state:'pending',readEligible:true,
      name:'workspace_read_file',args:JSON.stringify({path:'docs/'+i+'.md'})}));
    await button('Allow 4 reads').waitFor();
    await shot('batch');
    assert(await button('Allow 4 reads').evaluate(el=>{
      const rect=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.left+8,rect.bottom-2));
    }));
    await button('Allow 4 reads').click();
    await page.locator('details[data-mcp-activity] > summary').getByText('4 actions',{exact:true}).waitFor();
    await button('Details').click();
    await button('Allow reads for session').click();
    await button('Details').click();
    await button('Revoke reads').click();
    await button('Revoke reads').waitFor({state:'hidden'});
    await button('Hide details').click();
    const permissions=button('Session permissions');
    for(const option of ['Reads','Reads and edits only','All permitted tools']){
      await permissions.click();
      await button(option).click();
      if(option==='All permitted tools') await shot('session-menu');
      await button(option==='All permitted tools'?'Confirm allow all':'Apply for session').click();
      await permissions.getByText(option,{exact:true}).waitFor();
      await permissions.click();
      await button('Ask each time').click();
      await button('Revoke access').click();
      await permissions.getByText('Ask each time').waitFor();
    }
    await button('Chat context and recovery').click();
    await page.getByText('Preview recovery draft').click();
    await shot('recovery');
    await button('Insert recovery draft').click();
    const input=page.getByLabel('Message external agent');
    assert.match(await input.inputValue(),/Do not replay/);
    await input.fill('');
    data.jobs=[{id:'test',name:'workspace_run_command',state:'pending',currentContext:true,args:JSON.stringify({command:'npm test'})}];
    await page.setViewportSize({width:1024,height:800});
    await page.evaluate(()=>document.documentElement.classList.remove('dark'));
    await button('Allow once').waitFor();
    await shot('active');
    await permissions.click();
    await button('All permitted tools').click();
    await button('Confirm allow all').click();
    await permissions.getByText('All permitted tools',{exact:true}).waitFor();
    assert.equal(data.jobs[0].state,'pending');
    await permissions.click();
    await button('Ask each time').click();
    await button('Revoke access').click();
    await permissions.getByText('Ask each time').waitFor();
    await page.setViewportSize({width:360,height:720});
    await page.evaluate(async()=>{(await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage('tr');});
    await button('Oturum izinleri').waitFor();
    await shot('approval-tr');
    await button('Oturum izinleri').click();
    await button('İzin kapsamındaki tüm araçlar').click();
    await shot('permissions-tr');
    await page.keyboard.press('Escape');
    await page.evaluate(async()=>{(await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage('en');});
    await page.setViewportSize({width:1024,height:800});
    await button('Allow all for session').click();
    await page.getByText(/This allows all permitted tools for this chat/).waitFor();
    await button('Confirm allow all').click();
    assert.equal(data.allSession,true);
    assert.equal(data.readSession,true);
    assert.equal(data.jobs[0].state,'completed');
    await button('Details').click();
    await button('Revoke all').click();
    await button('Revoke all').waitFor({state:'hidden'});
    data.jobs=[{id:'deny-test',name:'workspace_run_command',state:'pending',args:JSON.stringify({command:'npm test'})}];
    await button('Deny').waitFor();
    await button('Deny').click();
    await button('Deny').waitFor({state:'hidden'});
    assert.equal(data.jobs[0].name,'workspace_run_command');
    assert.equal(data.jobs[0].state,'denied');
    await page.getByText('denied',{exact:true}).first().waitFor({state:'attached'});
    await button('Stop').click();
    await button('Start').waitFor();
    await page.setViewportSize({width:1120,height:900});
    await page.evaluate(()=>window.reopenSetup());
    await page.getByRole('radio',{name:'External MCP',exact:true}).check();
    await page.getByRole('combobox',{name:/^Connection/}).selectOption('source');
    await button('Use connection').waitFor();
    await shot('manual');
    await button('Use connection').click();
    await button('Start').waitFor();
    assert.equal(chat.rootId,'source');
    await page.evaluate(()=>window.openMcpCatalog());
    await page.getByText('Authentication review',{exact:true}).waitFor();
    await page.evaluate(()=>document.documentElement.classList.add('dark'));
    await page.setViewportSize({width:1024,height:780});
    await shot('integrations');
    await button('New connection').click();
    await page.getByLabel('Session name').fill('Design review');
    await page.getByLabel('Quick Tunnel',{exact:true}).check();
    await page.setViewportSize({width:1024,height:960});
    await shot('access');
    await page.evaluate(()=>window.openPlanFixture());
    await button('Explore this project').waitFor();
    const suggest=button('Analyze plan.md');
    assert.equal(await suggest.count(),0);
    await page.evaluate(()=>window.linkPlan());
    await suggest.waitFor();
    assert.equal(await page.evaluate(()=>window.planDraft()),'');
    await page.evaluate(async()=>{(await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage('tr');});
    await button("plan.md'yi analiz et").waitFor();
    await shot('manual-plan');
    await page.evaluate(async()=>{(await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage('en');});
    await suggest.click();
    assert.equal(await page.evaluate(()=>window.planDraft()),'Analyze plan.md — /workspace/saved plan/plan.md');
    await suggest.waitFor({state:'hidden'});
    assert.deepEqual(errors,[]);
    console.log('Passed MCP setup, copy, queue, rotation, approval, stop and overflow checks',output);
  } finally {await browser.close();await vite.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
