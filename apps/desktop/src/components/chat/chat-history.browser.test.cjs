const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const output=path.resolve(__dirname,'../../../../../../artifacts/mcp-shared-check');
async function run(){
  fs.mkdirSync(output,{recursive:true});
  const {createServer}=await import('vite');
  const vite=await createServer({root:path.resolve(__dirname,'../../..'),server:{host:'127.0.0.1',port:15375,hmr:false,watch:null}});
  await vite.listen();
  const origin=new URL(vite.resolvedUrls.local[0]).origin;
  const browser=await chromium.launch().catch(async error=>{await vite.close();throw error;});
  try{
    const page=await browser.newPage({viewport:{width:834,height:1080}});
    page.setDefaultTimeout(9000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route(origin+'/preview',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html class="dark"><head>
      <link rel="stylesheet" href="/src/styles/globals.css"><script type="module">
      import RefreshRuntime from '/@react-refresh'; RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$=()=>{}; window.$RefreshSig$=()=>type=>type; window.__vite_plugin_react_preamble_installed__=true;</script>
      </head><body><main id="app" style="display:flex;height:100vh"></main></body></html>`}));
    const messages=Array.from({length:90},(_,i)=>({id:'row-'+i,role:i%2?'assistant':'user',
      text:i===89?'The release checks passed. I updated both files and recorded the results in the board.':
        i===88?'Please finish the release checklist.':i%2?'### Review '+i+'\n\n'+('I checked the Windows installer and Linux packages. The verification report includes all platforms.\n\n').repeat(24):'Review milestone '+i+'.'}));
    messages[83].text='The release build is ready. I will verify the packages before publishing.';
    messages[84].text='Check the platform builds too.';
    messages[85].text='### Desktop verification\n\n- Windows installer and MSI passed.\n- Linux AppImage and Debian packages passed.\n- The updater manifest references the signed artifacts.';
    messages[86].text='What is left on the board?';
    messages[87].text='The final checks are complete. I will update the plan and attach the release report.';
    messages[89].tools=[{id:'read',name:'read_file',summary:'Read checklist',status:'completed'}];
    const members=['coordinator','desktop','api-review','qa'].map((name,i)=>({name,conversationId:name,role:i?'worker':'coordinator',state:i===1?'working':'completed',outcome:i===1?'running':'completed',model:'Gemini Helium',runtimeType:'antigravity'}));
    await page.route(origin+'/api/**',r=>{
      const u=new URL(r.request().url());
      if(u.pathname.endsWith('/messages')){
        const start=u.searchParams.has('anchor')?Number(u.searchParams.get('anchor').slice(4)):60;
        const first=Math.max(0,start-(u.searchParams.has('older')?30:0));
        return r.fulfill({json:{messages:messages.slice(first),revision:'rev'+first,bound:true,supported:true,hasOlder:first>0,
          swarm:{members,subagents:[],totalBoardCount:4,latestBoardSeq:4},
          inbox:[{id:'todo',delivery:'queue',text:'Check the update manifest.'}]}});
      }
      if(u.pathname.endsWith('/changes'))return r.fulfill({json:{mode:'project',files:[{path:'plan.md',status:'modified'},{path:'report.md',status:'added'}]}});
      return r.fulfill({json:[]});
    });
    await page.goto(origin+'/preview');
    await page.evaluate(async origin=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {ManualWorkspace}=await import('/src/components/manual/manual-workspace.tsx');
      const {useWorkspaceStore}=await import('/src/stores/workspace-store.ts');
      const {useManualStore}=await import('/src/stores/manual-store.ts');
      (await import('/src/lib/api-client.ts')).configureApiRuntime({origin});
      useWorkspaceStore.setState({activeWorkspaceId:'demo'});
      const agent={id:'cli',conversationId:'plan',name:'Release review',runtimeType:'antigravity',model:'Gemini Helium',cwd:'/workspace'};
      useManualStore.setState({mode:'manual',conversations:{demo:[{id:'plan',title:'Release plan',workspaceId:'demo',agents:[agent]}]},activeByWorkspace:{demo:'plan'}});
      (client.default||client).createRoot(document.getElementById('app')).render(React.createElement(ManualWorkspace));
    },origin);
    const view=page.locator('[data-chat-viewport=manual]');
    const latest=page.getByRole('button',{name:'Latest messages'});
    const swarm=page.getByRole('button',{name:/Swarm.*workers/});
    const shot=name=>page.screenshot({path:path.join(output,'manual-'+name+'.png'),animations:'disabled'});
    const bottom=()=>page.waitForFunction(()=>{
      const el=document.querySelector('[data-chat-viewport=manual]');
      return el && el.scrollHeight-el.clientHeight-el.scrollTop<2;
    },null,{timeout:3000});
    await swarm.waitFor();
    await page.evaluate(()=>document.fonts.ready);
    await bottom();
    await shot('latest');
    await view.evaluate(el=>el.scrollTop=0);
    await latest.waitFor();
    const first=view.locator('[data-chat-message]').first();
    const position=await first.evaluate(el=>el.getBoundingClientRect().top);
    await page.getByRole('button',{name:'Show older messages'}).click();
    await page.waitForFunction(()=>document.querySelectorAll('[data-chat-message]').length===60);
    const moved=await view.locator('[data-chat-message]').nth(30).evaluate(el=>el.getBoundingClientRect().top);
    assert.ok(Math.abs(moved-position)<2,'History anchor shifted: '+(moved-position));
    await view.evaluate(el=>el.scrollTop=el.scrollHeight-el.clientHeight-200);
    await shot('layout');
    const setLocale=lang=>page.evaluate(async value=>{
      (await import('/src/stores/language-store.ts')).useLanguageStore.getState().setLanguage(value);
    },lang);
    await setLocale('tr');
    await page.getByRole('button',{name:'Son mesajlara dön'}).waitFor();
    await shot('layout-tr');
    await setLocale('en');
    const edges=await page.evaluate(()=>['[data-turn-activity=pinned] > details','button[data-swarm-trigger]','section[aria-label="Changed files"]','[aria-label="Queued messages"] > div','form > div'].map(selector=>{
      const rect=document.querySelector(selector)?.getBoundingClientRect();
      return rect && [rect.left,rect.right];
    }));
    assert.ok(edges.every(e=>e && e[0]===edges[0][0] && e[1]===edges[0][1]),JSON.stringify(edges));
    await swarm.click();
    await page.getByRole('button',{name:'Roster',exact:true}).waitFor();
    await shot('dropdown');
    await setLocale('tr');
    await shot('dropdown-tr');
    await setLocale('en');
    await page.keyboard.press('Escape');
    await latest.click();
    await bottom();
    await latest.waitFor({state:'hidden'});
    await page.setViewportSize({width:430,height:830});
    await bottom().catch(async error=>{console.error(await view.evaluate(el=>[el.scrollTop,el.scrollHeight,el.clientHeight,document.querySelectorAll('[data-chat-message]').length]));throw error;});
    await shot('mobile');
    assert.deepEqual(errors,[]);
    console.log('PASS Manual initial tail, preserved older history, layout, dropdown, one-click latest and resize');

  }finally{await browser.close();await vite.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
