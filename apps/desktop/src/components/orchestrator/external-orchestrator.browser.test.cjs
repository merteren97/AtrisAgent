// Standalone Vite + Chromium. No public tunnel or workspace access.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../../..');
const output = path.resolve(__dirname, '../../../../../../artifacts/mcp');

async function run() {
  fs.mkdirSync(output, {recursive:true});
  const { createServer } = await import('vite');
  const vite = await createServer({root,server:{host:'127.0.0.1',port:15245,strictPort:false,hmr:false,watch:null}});
  await vite.listen();
  const origin = 'http://127.0.0.1:'+vite.httpServer.address().port;
  const browser = await chromium.launch().catch(async error=>{await vite.close(); throw error;});
  try {
    const page = await browser.newPage({viewport:{width:1024,height:800},permissions:['local-network-access']});
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', e=>{console.error(e);errors.push(e.message)});
    page.on('console',msg=>{if(msg.type()==='error'){console.error(msg.text());errors.push(msg.text())}});
    await page.route(origin+'/mcp-preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html class="dark"><head><link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import R from '/@react-refresh'; R.injectIntoGlobalHook(window); window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;
    </script></head><body><main style="display:flex;height:100vh;padding:12px" id="fixture"></main></body></html>`}));
    const base={workspaceId:'fixture',mode:'remote',connected:true,status:'ready'};
    const links=[
      {...base,kind:'orchestrator',id:'one',rootId:'one',title:'Gemini Web'},
      {...base,kind:'worker',id:'two',rootId:'two',title:'Code review'},
    ];
    const data={status:'ready',connected:true,access:'delegate',client:'MCP client',messages:[],jobs:[]};
    await page.route(origin+'/api/**',async r=>{
      const req=r.request(), endpoint=new URL(req.url()).pathname;
      if(endpoint==='/api/mcp/connections') return r.fulfill({json:links});
      if(endpoint.endsWith('/two/mcp')) return r.fulfill({json:{...data,access:'read',assignment:{assignmentId:'demo',role:'reviewer',title:'Review the revised sign-in flow',queued:0},jobs:[{id:'read',name:'workspace_read_file',state:'pending',args:JSON.stringify({path:'src/auth.ts',assignmentId:'demo'})}]}});
      if(endpoint.endsWith('/mcp')) return r.fulfill({json:data});
      if(endpoint==='/api/team-templates'&&req.method()==='POST') return r.fulfill({json:{...req.postDataJSON(),id:'demo'}});
      if(endpoint==='/api/agent-profiles'&&req.method()==='POST') return r.fulfill({json:{...req.postDataJSON(),id:'demo-profile'}});
      return r.fulfill({json:[]});
    });
    await page.goto(origin+'/mcp-preview',{waitUntil:'domcontentloaded',timeout:60000});
    await page.evaluate(async origin=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ScopedChatInspector}=await import('/src/components/orchestrator/scoped-chat-inspector.tsx');
      const {AgentsView}=await import('/src/components/agents/AgentsView.tsx');
      const {useWorkspaceStore}=await import('/src/stores/workspace-store.ts');
      const {useExternalRouting}=await import('/src/stores/external-routing-store.ts');
      const {useAccountStore}=await import('/src/stores/account-store.ts');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      useWorkspaceStore.setState({activeWorkspaceId:'fixture',workspaces:[{id:'fixture',name:'Demo project'}]});
      useAccountStore.setState({serviceOnline:true});
      const root=(client.default||client).createRoot(document.getElementById('fixture'));
      window.showTeams=()=>root.render(React.createElement(AgentsView));
      window.getAssignments=()=>useExternalRouting.getState().routes.fixture;
      root.render(React.createElement(ScopedChatInspector));
    },origin);
    const button=name=>page.getByRole('button',{name,exact:true});
    async function inspect(name) {
      await page.evaluate(()=>document.fonts.ready);
      await page.waitForTimeout(320);
      const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('[role=dialog],[role=menu],form,fieldset,header')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.tagName));
      assert.deepEqual(overflow,[]);
      if(name) await page.screenshot({path:path.join(output,name+'.png')});
    }
    await button('Coordinator model: Auto').click();
    await page.getByRole('button',{name:/Gemini Web/}).waitFor();
    await inspect('orchestrator');
    await page.getByRole('button',{name:/Gemini Web/}).click();
    await button('Back to mission').waitFor();
    await page.getByRole('heading',{name:'Gemini Web'}).waitFor();
    await button('Back to mission').click();
    await button('MCP worker inbox').click();
    await page.getByLabel('External worker',{exact:true}).waitFor();
    await button('Allow once').waitFor();
    await inspect('worker');
    await page.keyboard.press('Escape');
    await button('Coordinator model: Auto').click();
    await button('Connect external agent').click();
    await page.getByRole('heading',{name:'Connect an external coordinator'}).waitFor();
    await page.keyboard.press('Escape');
    await page.evaluate(()=>{document.documentElement.classList.remove('dark');window.showTeams()});
    await page.setViewportSize({width:1440,height:900});
    await page.getByRole('tab',{name:'Teams'}).click();
    await button('Create team template').first().click();
    await page.locator('#team-template-name').fill('Product engineering');
    await page.getByLabel('Reviewer runtime').selectOption('two');
    await page.getByLabel('Reviewer runtime').focus();
    await page.getByLabel('QA runtime').scrollIntoViewIfNeeded();
    await inspect('teams');
    await page.setViewportSize({width:720,height:600});
    await inspect();
    await page.getByRole('dialog').getByRole('button',{name:'Create',exact:true}).click();
    await page.waitForFunction(()=>window.getAssignments()?.teams.demo?.reviewer==='two');
    await page.getByRole('tab',{name:'Specialists'}).click();
    await button('Create your first specialist').click();
    await page.locator('#agent-profile-name').fill('Reviewer');
    await page.locator('#agent-profile-role').selectOption('reviewer');
    await page.getByLabel('Reviewer runtime').selectOption('two');
    await page.locator('#agent-profile-instructions').fill('Check regressions');
    await inspect();
    await page.getByRole('dialog').getByRole('button',{name:'Create specialist'}).click();
    await page.waitForFunction(()=>window.getAssignments()?.profiles['demo-profile']==='two');
    assert.deepEqual(errors,[]);
    console.log('External coordinator, worker inbox, team and profile runtime selection, and overflow checks passed.');
  } finally {await browser.close(); await vite.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1});
