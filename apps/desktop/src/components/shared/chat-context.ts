export interface ContextTool {
  id: string;
  name: string;
  status?: string;
  state?: string;
  path?: string;
  summary?: string;
  detail?: string;
  output?: string;
  result?: string;
}

export interface ContextEntry {
  role: string;
  failed?: boolean;
  text?: string;
  content?: string;
  thinking?: string;
  tools?: readonly ContextTool[];
}

export const invalidRequest = (text: string) =>
  !/Pipeline server returned 400|Command Not Found|Unity MCP/i.test(text)
  && /\bINVALID_ARGUMENT\b|(?:http|code|status|error)\s*[:=]?\s*400\b|\b400 Bad Request\b|Request contains an invalid argument/i.test(text);
const read = /^(?:workspace_)?(?:read_file[s]?|read_range|file_info|plan_read|board_read|asset_read)$/i;
const done = /^(?:completed|done|success|succeeded)$/;
const rejected = /^(?:denied|rejected|cancelled|canceled|failed|error)$/;
const oneLine = (text: string, limit: number) => text.replace(/\s+/g, ' ').trim().slice(0,limit);

// Rebuild from this chat's own transcript. Never persist a second copy of chat data or credentials.
export function chatCheckpoint(entries: readonly ContextEntry[], error?: string) {
  let chars = 0;
  let thinkingChars = 0;
  let request = '';
  let answer = '';
  let failed = false;
  const operations = new Map<string,ContextTool>();
  for (const entry of entries) {
    const body = entry.content ?? entry.text ?? '';
    chars += body.length;
    thinkingChars += entry.thinking?.length ?? 0;
    if (entry.role === 'user' || entry.role === 'user_message') {
      request = body;
      answer = '';
      failed = false;
      operations.clear();
    } else if (entry.role === 'assistant' || entry.role === 'orchestrator_message') {
      if (body.trim() && !entry.failed) answer = body;
    }
    if ((entry.failed || entry.role === 'event') && invalidRequest(body)) failed=true;
    for (const tool of entry.tools ?? []) {
      chars += (tool.summary?.length ?? 0) + (tool.detail?.length ?? 0) + (tool.output?.length ?? tool.result?.length ?? 0);
      operations.set(tool.id,tool);
    }
  }
  const reads = new Set<string>();
  const completed: string[] = [];
  const uncertain: string[] = [];
  let duplicates=0;
  let readBytes=0;
  for (const tool of operations.values()) {
    const state=tool.status ?? tool.state ?? '';
    const name=/^[a-zA-Z0-9_.:-]{1,90}$/.test(tool.name)?tool.name:'tool';
    if (rejected.test(state) && invalidRequest(tool.output ?? tool.result ?? '')) failed=true;
    if (read.test(tool.name)) {
      const target = tool.path || tool.detail || (tool.summary && /[./\\]/.test(tool.summary) ? tool.summary : '');
      if (target && done.test(state)) {
        const key=name+'\n'+target;
        if (reads.has(key)) duplicates++;
        reads.add(key);
      }
      const size = (tool.output ?? '').match(/\b(\d{1,10}) bytes\b/i);
      if (size) readBytes+=Number(size[1]);
    }
    if (done.test(state)) completed.push(name);
    else if (state!=='denied' && state!=='rejected') uncertain.push(name);
  }
  return {chars, thinkingChars, request:oneLine(request,900),answer:oneLine(answer,500),completed,uncertain,duplicates,readBytes,
    calls:operations.size, invalidArgument:failed || invalidRequest(error ?? ''),
    large: chars >= 56000 || readBytes >= 128*1024 || operations.size >= 20};
}

export function recoveryDraft(snapshot:ReturnType<typeof chatCheckpoint>, tr:boolean) {
  const list=(names:string[])=>{
    const counts=new Map<string,number>();
    for(const name of names) counts.set(name,(counts.get(name)??0)+1);
    return [...counts].slice(0,20).map(([name,n])=>n>1?name+' × '+n:name).join(', ');
  };
  return [
    tr?'Kayıtlı sohbetten devam et. Önce mevcut durumu kontrol et.':'Resume from the saved conversation. Verify current state first.',
    snapshot.request && (tr?'Son istek — ':'Last request — ')+snapshot.request,
    snapshot.answer && (tr?'Son yanıt özeti — ':'Latest response excerpt — ')+snapshot.answer,
    snapshot.completed.length ? (tr?'Tamamlandı — ':'Completed — ')+list(snapshot.completed) : '',
    snapshot.uncertain.length ? (tr?'Sonucunu doğrula — ':'Verify outcome — ')+list(snapshot.uncertain) : '',
    tr?'Yazma, komut, görev ve worker işlemlerini tekrarlama. Durum belirsizse önce sor. Yalnızca gerekli aralıkları oku, aynı anda en fazla iki okuma yap.':
      'Do not replay writes, commands, missions or worker launches. Ask if uncertain. Read only necessary ranges, at most two reads at once.',
  ].filter(Boolean).join('\n');
}
