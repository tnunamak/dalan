import {createMcpHandler,Server} from '@modelcontextprotocol/server';

export const DISCOVERY_VERSION='2026-07-28';
const METHOD='server/discover', VERSION='io.modelcontextprotocol/protocolVersion',
  CLIENT='io.modelcontextprotocol/clientInfo', CAPABILITIES='io.modelcontextprotocol/clientCapabilities';

// Generate discovery as SDK output; neither advertised capabilities nor a
// negotiated core revision creates a Dalan claim or enables the Tasks extension.
export async function sdkDiscovery({identity,capabilities,instructions,params={}}){
  const handler=createMcpHandler(()=>new Server(identity,{
    supportedProtocolVersions:[DISCOVERY_VERSION],capabilities,instructions,
    cacheHints:{[METHOD]:{ttlMs:0,cacheScope:'private'}},
  }),{legacy:'reject'});
  const meta=params?._meta??{};
  const version=meta[VERSION]??DISCOVERY_VERSION;
  const headers={'content-type':'application/json',accept:'application/json, text/event-stream',
    'mcp-protocol-version':version,'mcp-method':METHOD};
  try{
    const response=await handler.fetch(new Request('http://mcp.internal.invalid/',{method:'POST',headers}),{parsedBody:{
      jsonrpc:'2.0',id:1,method:METHOD,params:{...params,_meta:{
        ...meta,[VERSION]:version,[CLIENT]:meta[CLIENT]??{name:'dalan-compat',version:'1'},[CAPABILITIES]:meta[CAPABILITIES]??{},
      }},
    }});
    const frame=await response.json();
    if(frame.error)throw Object.assign(new Error('MCP discovery rejected'),{code:frame.error.code,data:frame.error.data});
    if(!frame.result)throw new Error('MCP discovery did not return a result');
    return frame.result;
  } finally {await handler.close();}
}
