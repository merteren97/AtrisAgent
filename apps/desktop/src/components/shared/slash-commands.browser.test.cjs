const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const output=path.resolve(__dirname,'../../../../../../artifacts/mcp-shared-check');

async function run(){
  fs.mkdirSync(output,{recursive:true});
  const {createServer}=await import('vite');
  const vite=await createServer({root:path.resolve(__dirname,'../../..'),server:{host:'127.0.0.1',port:15354,hmr:false,watch:null}});
  await vite.listen();
  const origin='http://127.0.0.1:'+vite.httpServer.address().port;
  let browser;
  try {
    browser=await chromium.launch();
    const page=await browser.newPage({viewport:{width:760,height:650}});
    page.setDefaultTimeout(10000);
    const errors=[],posts=[];
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
    await page.route(origin+'/preview',route=>route.fulfill({contentType:'text/html',body:
      '<!doctype html><html class="dark"><head><link rel="stylesheet" href="/src/styles/globals.css"></head><body><main id="root" class="flex h-screen flex-col justify-end bg-background p-3"></main></body></html>'}));
    await page.route(origin+'/api/**',route=>{
      if(route.request().method()==='POST') posts.push(route.request().url());
      return route.fulfill({json:[]});
    });
    await page.goto(origin+'/preview');
    await page.evaluate(async origin=>{
      const {default:React}=await import('/node_modules/.vite/deps/react.js');
      const client=await import('/node_modules/.vite/deps/react-dom_client.js');
      const {configureApiRuntime}=await import('/src/lib/api-client.ts');
      configureApiRuntime({origin});
      const {useWorkspaceStore}=await import('/src/stores/workspace-store.ts');
      useWorkspaceStore.setState({activeWorkspaceId:'fixture',workspaces:[{id:'fixture',name:'Example',path:'C:/fixture'}]});
      const {ChatComposer}=await import('/src/components/composer/chat-composer.tsx');
      const {ManualComposer}=await import('/src/components/manual/manual-composer.tsx');
      const root=(client.default||client).createRoot(document.getElementById('root'));
      window.sent=[];
      function Manual({runtimeType}){
        const [draft,onDraft]=React.useState('');
        const agent={id:runtimeType,name:runtimeType,runtimeType,model:'Default'};
        return React.createElement('div',{'data-command-scope':'manual'},React.createElement(ManualComposer,{
          draft,onDraft,agent,agents:[agent],native:true,live:true,pending:false,files:[],onSend:()=>window.sent.push(draft)
        }));
      }
      window.show=runtimeType=>root.render(runtimeType?React.createElement(Manual,{key:runtimeType,runtimeType}):React.createElement(ChatComposer));
      window.show();
    },origin);
    const input=page.locator('textarea').first();
    const list=page.getByRole('listbox',{name:'Commands'});
    await input.fill('/');
    await list.waitFor();
    await page.waitForTimeout(180);
    await page.screenshot({path:path.join(output,'slash-orchestrator.png')});
    await input.press('ArrowDown');
    await input.press('Tab');
    assert.equal(await input.inputValue(),'/agent ');
    await input.fill('/pl');
    await input.press('Enter');
    assert.equal(await input.inputValue(),'/plan ');
    await input.fill('/model');
    await input.press('Enter');
    await page.locator('[data-command-model][aria-expanded=true]').waitFor();
    await page.keyboard.press('Escape');
    await input.fill('/permissions');
    await input.press('Enter');
    await page.locator('[data-command-permissions][aria-expanded=true]').waitFor();
    await page.keyboard.press('Escape');
    await input.fill('/not-supported');
    await input.press('Enter');
    await page.getByText(/Unknown command/).waitFor();
    await input.fill('/compact');
    await input.press('Enter');
    await page.getByText(/needs an interactive CLI/).waitFor();
    assert.deepEqual(posts,[]);
    for(const [cli,command] of Object.entries({codex:'review',opencode:'theme',antigravity:'skills',claude_code:'doctor'})){
      await page.evaluate(cli=>window.show(cli),cli);
      const draft=page.getByLabel('Message '+cli,{exact:true});
      await draft.fill('/');
      await list.waitFor();
      await draft.press('Escape');
      await list.waitFor({state:'hidden'});
      await draft.fill('/'+command);
      await list.getByRole('option').first().click();
      assert.equal(await draft.inputValue(),'/'+command+' ');
      await draft.press('Enter');
      assert.equal(await page.evaluate(()=>window.sent.pop()),'/'+command+' ');
      await draft.fill('/model');
      await draft.press('Enter');
      await page.locator('[data-command-model][aria-expanded=true]').waitFor();
      await page.keyboard.press('Escape');
      await draft.fill('/unsupported');
      await page.getByRole('button',{name:'Send',exact:true}).click();
      assert.deepEqual(await page.evaluate(()=>window.sent),[]);
      if(cli==='antigravity'){
        await draft.fill('/');
        await list.waitFor();
        await page.waitForTimeout(150);
        await page.screenshot({path:path.join(output,'slash-manual.png')});
      }
    }
    assert.deepEqual(errors,[]);
    console.log('Slash command browser checks passed');
  } finally {await browser?.close();await vite.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
