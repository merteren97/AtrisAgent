const {chromium}=require('playwright'), assert=require('node:assert/strict');
(async()=>{
 const ext=__dirname;
 const ctx=await chromium.launchPersistentContext('',{channel:'chromium',headless:true,args:['--disable-extensions-except='+ext,'--load-extension='+ext]});
 try{
  await ctx.route('**/*',r=>r.fulfill({contentType:'text/html',body:'<textarea aria-label="prompt"></textarea><button class="send-button" onclick="document.title=\'sent\';history.pushState(null,\'\',\'/app/abc\')">Send</button>'}));
  const page=await ctx.newPage();page.setDefaultTimeout(9000);
  const url='https://gemini.google.com/app#atris-mcp=00000000-0000-4000-8000-000000000001.chat';
  await page.goto(url);
  await page.locator('textarea').fill('unsent draft');
  await page.getByText('Confirm & Prefill',{exact:true}).click();
  assert.equal(await page.locator('textarea').inputValue(),'unsent draft');
  await page.locator('textarea').fill('');
  await page.getByText('Confirm & Prefill',{exact:true}).click();
  assert.equal(new URL(page.url()).hash,'');
  assert.match(await page.locator('textarea').inputValue(),/chat_history/);
  await page.getByText('Send prepared prompt',{exact:true}).click();
  await page.waitForFunction(()=>document.title==='sent');
  await page.waitForTimeout(1700);
  const next=await ctx.newPage();await next.goto(url);
  await page.getByText('Confirm & Prefill',{exact:true}).waitFor();
  console.log('PASS MV3 load, prompt preparation, user-confirmed send and re-open on simulated Gemini');
 }finally{await ctx.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
