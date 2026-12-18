// Advertise only the routing and chat surface to browser clients.
// Local clients and older clients caching direct tool names stay compatible.
export const discoveryNames = new Set(['session_list','session_call','session_tools','tools_search','tools_describe',
  'chat_history','chat_send','task_list','task_status','worker_next','worker_complete']);

type Entry = {name:string; description?:string; inputSchema:object};
export function discover(catalog:Entry[], args:Record<string,unknown>, describe:boolean) {
  if (describe) {
    const entry=catalog.find(t=>t.name===args.name);
    if (!entry) throw Error('Tool unavailable in this session.');
    return entry;
  }
  const query=args.query ?? '';
  if (typeof query!=='string' || query.length>128) throw Error('Invalid tool query.');
  const words=query.toLowerCase().trim().split(/\s+/);
  return catalog.filter(t=>words.every(w=>(t.name+' '+t.description).toLowerCase().includes(w)))
    .map(t=>({name:t.name,description:t.description?.split(' Supply a unique operationId')[0]}));
}
