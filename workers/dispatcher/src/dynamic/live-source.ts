/**
 * Builds an additional entry module around the customer's unmodified modules.
 * Upload with the original class names/bindings and NO migrations property.
 * Reserved routes and SQLite objects are deliberately distinct from the frozen shim.
 */
export interface BuildWfpLiveSourceOptions {
  classNames: string[];
  bindingMap: Record<string, string>;
  /** App-scoped derived key, never the platform-wide migration secret. */
  hmacSecret: string;
  customerModule: string;
  dispatchScriptName: string;
  /** Fixed trusted dispatcher endpoint used to resolve an interrupted handoff. */
  ownershipAuthorityUrl?: string;
  authorityBindingName?: string;
  extraRpcMethods?: string[];
}

export function buildWfpLiveSource(options: BuildWfpLiveSourceOptions): string {
  const classes = [...new Set(options.classNames)];
  for (const name of classes) {
    if (!/^[$A-Z_a-z][$\w]*$/.test(name) || name === 'default') throw new Error(`Unsafe DO export: ${name}`);
  }
  if (!options.dispatchScriptName) throw new Error('Live migration requires the dispatch script identity');
  if (!options.hmacSecret) throw new Error('Live migration requires an HMAC secret');
  if (!options.customerModule || options.customerModule.includes('\0')) throw new Error('Missing customer entry module');
  if (options.ownershipAuthorityUrl && new URL(options.ownershipAuthorityUrl).protocol !== 'https:') throw new Error('Live ownership authority requires HTTPS');
  const classExports = classes.map((name) => `export const ${name} = wrapClass(Customer.${name}, ${JSON.stringify(name)});`).join('\n');
  return `import { DurableObject as LiveDurableObject } from 'cloudflare:workers';
import * as Customer from ${JSON.stringify(options.customerModule)};
export * from ${JSON.stringify(options.customerModule)};
const HMAC_SECRET = ${JSON.stringify(options.hmacSecret)};
const BINDING_MAP = ${JSON.stringify(options.bindingMap)};
const DISPATCH_SCRIPT_NAME = ${JSON.stringify(options.dispatchScriptName)};
const OWNERSHIP_AUTHORITY_URL = ${JSON.stringify(options.ownershipAuthorityUrl || 'https://live-authority.internal/__chiridion_migrate/live-ownership')};
const AUTHORITY_BINDING = ${JSON.stringify(options.authorityBindingName || '__CHIRIDION_AUTHORITY')};
const EXTRA_RPC_METHODS = ${JSON.stringify(options.extraRpcMethods || [])};
const PREFIX = '/__chiridion_live/';
const META = '__chiridion_live_meta';
const LOG = '__chiridion_changes';
const KVLOG = '__chiridion_kv_changes';
const RUNTIMES = new WeakMap();
const TRIGGER_PREFIX = '__chiridion_live_';
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FENCE_MS = 5000;
const quote = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const literal = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const json = (value, status = 200) => Response.json(value, {status});
const err = (message, status = 409) => Object.assign(new Error(message), {status});
async function hash(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
function encode(value) {
  if (value === undefined) return {__t:'undefined'};
  if (value === null) return value;
  if (typeof value === 'number' && (!Number.isFinite(value)||Object.is(value,-0))) return {__t:'num',v:Object.is(value,-0)?'-0':String(value)};
  if (typeof value === 'function' || typeof value === 'symbol') throw err('Unsupported structured value');
  if (typeof value === 'bigint') return {__t:'bi',v:value.toString()};
  if (value instanceof ArrayBuffer) {const encoded=encode(new Uint8Array(value));return {...encoded,__t:'ab'};}
  if (value instanceof Uint8Array) {
    let raw = ''; for (let n=0;n<value.length;n+=8192) raw += String.fromCharCode(...value.subarray(n,n+8192));
    return {__t:'u8',b64:btoa(raw)};
  }
  if (value instanceof Date) {if(!Number.isFinite(value.getTime()))throw err('Invalid Date value');return {__t:'date',ms:value.getTime()};}
  if (Array.isArray(value)) {
    if(Object.keys(value).length!==value.length)throw err('Sparse arrays or array properties require lossless export');
    for(let i=0;i<value.length;i++)if(!Object.hasOwn(value,i))throw err('Sparse arrays require lossless export');
    return value.map(encode);
  }
  if (typeof value === 'object' && Object.getPrototypeOf(value)!==Object.prototype) throw err('Unsupported KV structured value; lossless export required');
  if (typeof value === 'object') return {__t:'obj',v:Object.entries(value).map(([k,v])=>[k,encode(v)])};
  return value;
}
function decode(value){
  if(Array.isArray(value))return value.map(decode);
  if(!value||typeof value!=='object')return value;
  if(value.__t==='undefined')return undefined;
  if(value.__t==='bi')return BigInt(value.v);
  if(value.__t==='num')return value.v==='-0'?-0:Number(value.v);
  if(value.__t==='u8')return Uint8Array.from(atob(value.b64),c=>c.charCodeAt(0));
  if(value.__t==='ab')return Uint8Array.from(atob(value.b64),c=>c.charCodeAt(0)).buffer;
  if(value.__t==='date')return new Date(value.ms);
  if(value.__t==='obj')return Object.fromEntries(value.v.map(([k,v])=>[k,decode(v)]));
  throw err('Invalid encoded value',400);
}
async function encodedRequest(request){
  let body=null;
  if(request.method!=='GET'&&request.method!=='HEAD'){
    const bytes=new Uint8Array(await request.arrayBuffer());let raw='';
    for(let n=0;n<bytes.length;n+=8192)raw+=String.fromCharCode(...bytes.subarray(n,n+8192));
    body=btoa(raw);
  }
  return {url:request.url,method:request.method,headers:[...request.headers],body};
}
function decodedRequest(value){
  if(!value||typeof value.url!=='string'||typeof value.method!=='string'||!Array.isArray(value.headers))throw err('Invalid forwarded request',400);
  return new Request(value.url,{method:value.method,headers:value.headers,...(value.body===null?{}:{body:Uint8Array.from(atob(value.body),c=>c.charCodeAt(0))})});
}
async function authorized(request) {
  const stamp = request.headers.get('x-chiridion-migration-ts');
  const sig = request.headers.get('x-chiridion-migration-sig');
  if (!stamp || !sig || !Number.isFinite(Number(stamp)) || Math.abs(Date.now()-Number(stamp))>60000 || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const key = await crypto.subtle.importKey('raw',new TextEncoder().encode(HMAC_SECRET),{name:'HMAC',hash:'SHA-256'},false,['verify']);
  const url = new URL(request.url);
  if(url.searchParams.get('dispatchScriptName')!==DISPATCH_SCRIPT_NAME)return false;
  const bytes = Uint8Array.from(sig.match(/../g), x=>parseInt(x,16));
  return crypto.subtle.verify('HMAC',key,bytes,new TextEncoder().encode(Number(stamp)+':'+url.pathname+url.search+':'+await hash(await request.clone().text())));
}
function runtime(ctx){const value=RUNTIMES.get(ctx);if(!value)throw err('Missing live runtime');return value;}
function readMeta(ctx) {
  const state=runtime(ctx);if(state.metaLoaded)return state.meta;
  try{const row=ctx.storage.sql.exec('SELECT value FROM '+quote(META)+' WHERE id=1').toArray()[0];state.meta=row?JSON.parse(row.value):null;}
  catch(error){if(!String(error).includes('no such table'))throw error;state.meta=null;}
  state.metaLoaded=true;
  return state.meta;
}
function writeMeta(ctx, meta) {
  ctx.storage.sql.exec('INSERT OR REPLACE INTO '+quote(META)+' (id,value) VALUES (1,?)',JSON.stringify(meta));
  const state=runtime(ctx);state.meta=meta;state.metaLoaded=true;wake(ctx);
}
function wake(ctx){const state=runtime(ctx);for(const resolve of state.waiters)resolve();state.waiters.clear();}
function assertWritable(ctx) {
  const meta = readMeta(ctx);
  if (meta && (meta.committed || meta.transferPending || meta.fenceUntil>Date.now())) throw err('Live migration write fence active',503);
}
async function waitForGate(ctx,timeoutMs=Infinity){
  const state=runtime(ctx),meta=readMeta(ctx);
  await new Promise(resolve=>{
    let done=false;const finish=()=>{if(done)return;done=true;clearTimeout(timer);state.waiters.delete(finish);resolve();};
    const delay=Math.min(timeoutMs,meta?.fenceUntil>Date.now()?Math.max(1,meta.fenceUntil-Date.now()):100);
    const timer=setTimeout(finish,delay);state.waiters.add(finish);
  });
}
async function admission(ctx){
  const state=runtime(ctx);
  for(;;){
    const meta=readMeta(ctx);
    if(meta?.transferPending&&meta.fenceUntil<=Date.now()){
      try{await reconcileOwnership(ctx);}catch{await waitForGate(ctx);continue;}
    }
    if(readMeta(ctx)?.committed)return null;
    if(state.closing||readMeta(ctx)?.transferPending||readMeta(ctx)?.fenceUntil>Date.now()){await waitForGate(ctx);continue;}
    state.active++;
    let released=false;return ()=>{if(released)return;released=true;state.active--;wake(ctx);};
  }
}
async function closeAndDrain(ctx,timeoutMs){
  const state=runtime(ctx);if(state.closing)throw err('A fence is already draining');
  state.closing=true;const deadline=Date.now()+timeoutMs;
  try{
    while(state.active){
      if(Date.now()>=deadline)throw err('Active requests did not drain before the deadline');
      await waitForGate(ctx,Math.max(1,deadline-Date.now()));
    }
  }catch(error){state.closing=false;wake(ctx);throw error;}
}
function releaseGate(ctx){runtime(ctx).closing=false;wake(ctx);}
async function authorityRequest(ctx,path,value) {
  if(!OWNERSHIP_AUTHORITY_URL)throw err('Live ownership authority is not configured',503);
  const url=new URL(OWNERSHIP_AUTHORITY_URL),stamp=Date.now();
  if(path)url.pathname=path;
  const body=JSON.stringify(value);
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(HMAC_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=[...new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(stamp+':'+url.pathname+':'+await hash(body))))].map(b=>b.toString(16).padStart(2,'0')).join('');
  const binding=runtime(ctx).env[AUTHORITY_BINDING];if(!binding?.fetch)throw err('Live ownership authority binding is unavailable',503);
  return binding.fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-chiridion-migration-ts':String(stamp),'x-chiridion-migration-sig':signature},body});
}
function ownershipIdentity(meta){return {dispatchScriptName:DISPATCH_SCRIPT_NAME,className:meta.className,objectId:meta.objectId,migrationId:meta.migrationId};}
async function ownershipDecision(ctx,meta) {
  const response=await authorityRequest(ctx,null,ownershipIdentity(meta));
  if(!response.ok)throw err('Live ownership authority is unavailable',503);
  const decision=await response.json();
  if(decision.migrationId!==meta.migrationId||!['wfp','pending','dynamic'].includes(decision.ownership))throw err('Invalid live ownership decision',503);
  if(decision.ownership==='pending')throw err('Live ownership transfer remains pending',503);
  return decision.ownership;
}
async function forwardOwned(ctx,kind,payload){
  const meta=readMeta(ctx);if(!meta?.committed)throw err('Source ownership is not committed',503);
  const hop=Number(payload.hop||0)+1;if(!Number.isInteger(hop)||hop>4)throw err('Live forwarding hop limit exceeded',508);
  const response=await authorityRequest(ctx,'/__chiridion_migrate/live-forward',{...ownershipIdentity(meta),kind,...payload,hop});
  if(kind==='fetch')return response;
  if(!response.ok){
    const text=await response.text();let failure;try{failure=JSON.parse(text);}catch{}
    const error=err(failure?.error||'Forwarded RPC failed (HTTP '+response.status+')',response.status);
    if(failure?.customerError&&typeof failure.name==='string')error.name=failure.name;throw error;
  }
  const result=await response.json();if(!result.ok)throw err(result.error||'Forwarded RPC failed',502);
  return decode(result.value);
}
async function reconcileOwnership(ctx,requireCommitted=false,force=false) {
  let meta=readMeta(ctx);if(!meta)return;
  if(meta.committed)return;
  if(!meta.transferPending){if(requireCommitted)throw err('Transfer is not prepared');return;}
  if(!requireCommitted&&!force&&meta.fenceUntil>Date.now())return;
  const generation=meta.migrationId,ownership=await ownershipDecision(ctx,meta);
  meta=readMeta(ctx);if(!meta||meta.migrationId!==generation||!meta.transferPending)throw err('Transfer changed during ownership resolution',503);
  if(ownership==='dynamic'){
    meta.committed=true;meta.transferPending=false;writeMeta(ctx,meta);await ctx.storage.sync();
  }else{
    if(requireCommitted)throw err('Live transfer has not committed');
    meta.transferPending=false;meta.fenceUntil=0;writeMeta(ctx,meta);await ctx.storage.sync();
  }
}
async function allowCustomer(ctx) {await reconcileOwnership(ctx);assertWritable(ctx);}
// Customer code receives guarded storage from its constructor onward. This catches
// retained SQL handles, async continuations, KV writes, alarms and transaction callbacks.
// The control plane retains raw storage separately and never exposes it to customer code.
function kvExists(storage,key){const first=storage.kv.list({prefix:key,limit:1})[Symbol.iterator]().next();return !first.done&&first.value[0]===key;}
function kvSize(key,value){return new TextEncoder().encode(JSON.stringify({key,value:encode(value)})).byteLength;}
function recordKvKeys(ctx,keys){
  const meta=readMeta(ctx);if(!meta)return;
  for(const key of new Set(keys)){
    const present=kvExists(ctx.storage,key),value=present?ctx.storage.kv.get(key):undefined;
    ctx.storage.sql.exec('INSERT INTO '+quote(KVLOG)+'(key,was_present,was_bytes) VALUES(?,?,?)',key,Number(present),present?kvSize(key,value):0);
  }
}
async function settleKv(ctx){const state=runtime(ctx);while(state.kvPending.size)await Promise.allSettled([...state.kvPending]);}
function unsafeSql(ctx,text){
  const meta=readMeta(ctx);if(!meta)return;
  const normalized=String(text).replace(/--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\//g,' ').replace(/'(?:''|[^'])*'/g,"''");
  if(/(?:^|;)\\s*VACUUM\\b/i.test(normalized))throw err('VACUUM is not permitted during live tracking');
  const assignment=/^\\s*UPDATE\\b[\\s\\S]*?\\bSET\\b([\\s\\S]*?)(?:\\bWHERE\\b|\\bRETURNING\\b|;|$)/i.exec(normalized)?.[1]?.replace(/["\\x60\\[\\]]/g,'');
  if(assignment&&/\\b(?:rowid|_rowid_|oid)\\b\\s*=/i.test(assignment))throw err('Rowid reassignment is not permitted during live tracking');
}
function prepareContext(ctx,env) {
  const rawStorage=ctx.storage;
  const control=new Proxy(ctx,{get(target,key){if(key==='storage')return rawStorage;const v=Reflect.get(target,key,target);return typeof v==='function'?v.bind(target):v;}});
  const state={env,metaLoaded:false,meta:null,active:0,closing:false,waiters:new Set(),kvPending:new Set()};RUNTIMES.set(control,state);
  const waitUntil=ctx.waitUntil.bind(ctx);
  Object.defineProperty(ctx,'waitUntil',{configurable:true,value:(promise)=>{
    state.active++;const done=()=>{state.active--;wake(control);};Promise.resolve(promise).then(done,done);return waitUntil(promise);
  }});
  const acceptWebSocket=ctx.acceptWebSocket.bind(ctx);
  Object.defineProperty(ctx,'acceptWebSocket',{configurable:true,value:(...args)=>{
    if(readMeta(control))throw err('Live migration does not support accepting WebSockets while tracking');
    return acceptWebSocket(...args);
  }});
  const wrapStorage = (storage) => new Proxy(storage, {get(target,key) {
    if (key === 'sql') return new Proxy(target.sql,{get(sql,name) {
      if (name === 'exec') return (...args)=>{assertWritable(control);unsafeSql(control,args[0]);return sql.exec(...args);};
      const v=Reflect.get(sql,name,sql);return typeof v==='function'?v.bind(sql):v;
    }});
    if (key === 'kv') return new Proxy(target.kv,{get(kv,name) {
      const v=Reflect.get(kv,name,kv);if(typeof v!=='function')return v;
      return (...args)=>{
        if(['put','delete','deleteAll'].includes(name)){
          assertWritable(control);const keys=name==='deleteAll'?[...kv.list()].map(([k])=>k):[args[0]];recordKvKeys(control,keys);
        }
        return v.apply(kv,args);
      };
    }});
    const v=Reflect.get(target,key,target);if(typeof v!=='function')return v;
    if (key === 'transaction') return (fn)=>v.call(target, tx=>fn(wrapStorage(tx)));
    return (...args)=>{
      if(['put','delete','deleteAll','setAlarm','deleteAlarm','transactionSync'].includes(key))assertWritable(control);
      const changing=['put','delete','deleteAll'].includes(key);
      if(changing){const keys=key==='deleteAll'?[...rawStorage.kv.list()].map(([k])=>k):key==='put'&&typeof args[0]!=='string'?Object.keys(args[0]):Array.isArray(args[0])?args[0]:[args[0]];recordKvKeys(control,keys);}
      const result=v.apply(target,args);
      if(changing&&result?.then){state.kvPending.add(result);const done=()=>state.kvPending.delete(result);result.then(done,done);}
      return result;
    };
  }});
  Object.defineProperty(ctx,'storage',{value:wrapStorage(rawStorage),configurable:true});
  return {native:ctx,control};
}
function schema(ctx) {
  const rows=ctx.storage.sql.exec("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*' ORDER BY type,name").toArray();
  const meta=readMeta(ctx),owned=new Set([META,LOG,KVLOG,...(meta?.trackingTriggers||[]).map(t=>t.name)]);
  return rows.filter(r=>!owned.has(r.name)).map(r=>({type:r.type,name:r.name,tblName:r.tbl_name,sql:r.sql}));
}
function tableMetas(ctx, objects) {
  return objects.filter(o=>o.type==='table').map(o=>{
    if (/^CREATE\\s+VIRTUAL\\s+TABLE/i.test(o.sql)) throw err('Live migration does not support virtual tables: '+o.name);
    if(ctx.storage.sql.exec('PRAGMA foreign_key_list('+quote(o.name)+')').toArray().length)throw err('Foreign-key tables require a migration that preserves cascading effects: '+o.name);
    const info=ctx.storage.sql.exec('PRAGMA table_xinfo('+quote(o.name)+')').toArray();
    if(info.some(c=>Number(c.hidden)!==0))throw err('Live migration requires ordinary writable columns: '+o.name);
    const columns=info.map(c=>String(c.name));
    const primary=info.filter(c=>Number(c.pk)>0).sort((a,b)=>Number(a.pk)-Number(b.pk)).map(c=>String(c.name));
    const without=/\\bWITHOUT\\s+ROWID\\b/i.test(o.sql);
    const alias=['rowid','_rowid_','oid'].find(n=>!columns.some(c=>c.toLowerCase()===n));
    if(without&&!primary.length)throw err('No stable table key: '+o.name);
    const pkIndex=ctx.storage.sql.exec('PRAGMA index_list('+quote(o.name)+')').toArray().find(i=>i.origin==='pk');
    const integerAlias=!without&&primary.length===1&&String(info.find(c=>c.name===primary[0])?.type).toUpperCase()==='INTEGER'&&!pkIndex;
    const usePrimary=without||(primary.length>0&&!integerAlias);
    if(!usePrimary&&!alias)throw err('All rowid aliases are shadowed: '+o.name);
    if(usePrimary&&!without&&!/\\bSTRICT\\s*$/i.test(o.sql)&&primary.some(name=>!Number(info.find(c=>c.name===name)?.notnull)))throw err('Nullable primary keys require NOT NULL or STRICT for live migration: '+o.name);
    let keyCollations=['BINARY'];
    if(usePrimary){
      if(!pkIndex)throw err('Missing primary key index: '+o.name);
      keyCollations=ctx.storage.sql.exec('PRAGMA index_xinfo('+quote(pkIndex.name)+')').toArray().filter(c=>Number(c.key)).map(c=>String(c.coll||'BINARY').toUpperCase());
      if(keyCollations.some(c=>!['BINARY','NOCASE','RTRIM'].includes(c)))throw err('Unsupported key collation: '+o.name);
    }
    return {name:o.name,columns,keyColumns:usePrimary?primary:[alias],keyCollations,hasRowid:!usePrimary,...(!usePrimary?{rowidAlias:alias}:{}),...(usePrimary&&!without&&alias?{physicalRowidAlias:alias}:{}),sql:o.sql};
  });
}
function keyExpr(table, prefix='') {
  return 'json_array('+table.keyColumns.map(c=>{
    const x=prefix+quote(c);
    return "json_object('type',typeof("+x+"),'value',CASE WHEN typeof("+x+")='blob' THEN hex("+x+") WHEN typeof("+x+")='integer' THEN CAST("+x+" AS TEXT) ELSE "+x+' END)';
  }).join(',')+')';
}
function keyBindings(key) {
  if(!Array.isArray(key)||key.some(c=>!c||!['integer','real','text','blob','null'].includes(c.type)))throw err('Invalid key',400);
  return key.map(c=>c.type==='blob'?Uint8Array.from(String(c.value).match(/../g)||[],x=>parseInt(x,16)):c.value);
}
function keyPlaceholder(cell) {return cell.type==='integer'?'CAST(? AS INTEGER)':'?';}
function orderedKeys(table){return table.keyColumns.map((c,i)=>quote(c)+(table.hasRowid?'':' COLLATE '+quote(table.keyCollations?.[i]||'BINARY')));}
function keyWhere(table,key,operator='=') {
  if(key.length!==table.keyColumns.length)throw err('Invalid key width',400);
  return '('+orderedKeys(table).join(',')+') '+operator+' ('+key.map(keyPlaceholder).join(',')+')';
}
function latestSequence(ctx){return Number(ctx.storage.sql.exec('SELECT COALESCE(MAX(seq),0) AS seq FROM '+quote(LOG)).one().seq);}
function rowColumns(table){return keyExpr(table)+' AS __live_key,'+table.columns.map(quote).join(',')+','+table.columns.map(c=>'typeof('+quote(c)+')').join(',')+(table.physicalRowidAlias?',CAST('+quote(table.physicalRowidAlias)+' AS TEXT)':'');}
function decodedRow(table,tuple){
  const types=tuple.slice(1+table.columns.length,1+2*table.columns.length),values=tuple.slice(1,1+table.columns.length).map((value,index)=>{
    if(types[index]==='integer'&&!Number.isSafeInteger(value))throw err('Unsafe SQLite integer; lossless export required');return encode(value);
  });
  return {key:JSON.parse(tuple[0]),types,values,...table.physicalRowidAlias?{physicalRowid:String(tuple[1+2*table.columns.length])}:{}};
}
function userVersion(ctx){
  const state=runtime(ctx);if(state.userVersionUnsupported)return {userVersionSupported:false,userVersionUnavailable:'SQLITE_AUTH'};
  try{return {userVersionSupported:true,userVersion:Number(ctx.storage.sql.exec('PRAGMA user_version').one().user_version)};}
  catch(error){if(!/SQLITE_AUTH|not authorized/.test(String(error)))throw error;state.userVersionUnsupported=true;return {userVersionSupported:false,userVersionUnavailable:'SQLITE_AUTH'};}
}
function readRow(ctx,table,key) {
  const r=ctx.storage.sql.exec('SELECT '+rowColumns(table)+' FROM '+quote(table.name)+' WHERE '+keyWhere(table,key),...keyBindings(key)).raw().next();
  return r.done?null:decodedRow(table,r.value);
}
function captureChanges(ctx,meta,after,limit){
  const latestSeq=latestSequence(ctx),changes=[];let bytes=0;
  for(const change of ctx.storage.sql.exec('SELECT seq,tbl,key FROM '+quote(LOG)+' WHERE seq>? ORDER BY seq LIMIT ?',after,limit)){
    const table=meta.tables.find(t=>t.name===change.tbl);if(!table)throw err('Change references unknown table');
    const key=JSON.parse(change.key),item={seq:Number(change.seq),table:table.name,key,row:readRow(ctx,table,key)};
    const size=new TextEncoder().encode(JSON.stringify(item)).byteLength;if(size>MAX_BYTES)throw err('Single change exceeds bounded page size');
    if(changes.length&&bytes+size>MAX_BYTES)break;changes.push(item);bytes+=size;
  }
  const nextSeq=changes.length?changes[changes.length-1].seq:after;
  return {changes,nextSeq,latestSeq,done:nextSeq>=latestSeq,bytes};
}
async function checkedMeta(ctx,id) {
  const meta=readMeta(ctx);if(!meta||meta.migrationId!==id)throw err('Migration session does not match');
  const version=userVersion(ctx);
  if(meta.userVersionSupported&&(version.userVersionSupported!==true||version.userVersion!==meta.userVersion))throw err('SQLite user_version changed during live migration');
  if(await hash(JSON.stringify(schema(ctx)))!==meta.schemaFingerprint)throw err('Schema changed during live migration');
  const actual=ctx.storage.sql.exec("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB '__chiridion_live_*' ORDER BY name").toArray();
  if(JSON.stringify(actual)!==JSON.stringify(meta.trackingTriggers))throw err('Live tracking triggers changed during migration');
  return meta;
}
async function status(ctx,meta,counts) {
  await settleKv(ctx);
  meta=readMeta(ctx);
  // Capture first presence after the previous accounting point, then compare
  // current presence. BEFORE + AFTER records handle IGNORE, REPLACE and nested
  // triggers without requiring recursive_triggers or a copy of every row key.
  const latest=latestSequence(ctx);
  if(counts){
    const first=new Map();
    for(const change of ctx.storage.sql.exec('SELECT tbl,key,was_present FROM '+quote(LOG)+' WHERE seq>? ORDER BY seq',meta.countSeq||0)){
      const table=meta.tables.find(t=>t.name===change.tbl);if(!table)throw err('Count change references unknown table');
      const canonical=JSON.parse(change.key).map((cell,index)=>{
        if(cell.type==='text')return ['text',table.keyCollations?.[index]==='NOCASE'?cell.value.replace(/[A-Z]/g,c=>c.toLowerCase()):table.keyCollations?.[index]==='RTRIM'?cell.value.replace(/ +$/,''):cell.value];
        if(cell.type==='integer')return ['number',BigInt(cell.value).toString()];
        if(cell.type==='real'&&Number.isInteger(cell.value))return ['number',BigInt(cell.value).toString()];
        return [cell.type,cell.value];
      });
      const identity=JSON.stringify([change.tbl,canonical]);
      if(!first.has(identity))first.set(identity,change);
    }
    const nextCounts={...meta.tableCounts};
    for(const change of first.values()){
      const table=meta.tables.find(t=>t.name===change.tbl);if(!table)throw err('Count change references unknown table');
      nextCounts[table.name]+=Number(readRow(ctx,table,JSON.parse(change.key))!==null)-Number(change.was_present);
    }
    meta.tableCounts=nextCounts;meta.countSeq=latest;writeMeta(ctx,meta);
  }
  let sqliteSequence=[];try{sqliteSequence=ctx.storage.sql.exec("SELECT name,CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name NOT GLOB '__chiridion_*'").toArray();}catch{}
  const latestKvSeq=Number(ctx.storage.sql.exec('SELECT COALESCE(MAX(seq),0) AS seq FROM '+quote(KVLOG)).one().seq);
  if(counts){
    if(!meta.kvMeasured){
      if(meta.fenceUntil>Date.now())throw err('KV must be measured before fencing');
      meta.kvCount=0;meta.kvBytes=0;
      for(const [key,value] of ctx.storage.kv.list()){meta.kvCount++;meta.kvBytes+=kvSize(key,value);}
      meta.kvMeasured=true;
    }else{
      const first=new Map();for(const change of ctx.storage.sql.exec('SELECT key,was_present,was_bytes FROM '+quote(KVLOG)+' WHERE seq>? ORDER BY seq',meta.kvCountSeq||0))if(!first.has(change.key))first.set(change.key,change);
      for(const change of first.values()){
        const present=kvExists(ctx.storage,change.key);meta.kvCount+=Number(present)-Number(change.was_present);
        meta.kvBytes+=(present?kvSize(change.key,ctx.storage.kv.get(change.key)):0)-Number(change.was_bytes);
      }
    }
    meta.kvCountSeq=latestKvSeq;writeMeta(ctx,meta);
  }
  const kvCount=counts?meta.kvCount:undefined,kvBytes=counts?meta.kvBytes:undefined;
  const tableCounts=counts?meta.tableCounts:undefined;
  const alarmValues=[await ctx.storage.getAlarm(),meta.pendingAlarmMs].filter(v=>typeof v==='number');
  const alarmMs=alarmValues.length?Math.min(...alarmValues):null;
  return {ok:true,migrationId:meta.migrationId,hexId:ctx.id.toString(),schemaFingerprint:meta.schemaFingerprint,schema:meta.schema,tables:meta.tables,latestSeq:Number(latest),alarmMs,pendingAlarmMs:meta.pendingAlarmMs||null,...userVersion(ctx),latestKvSeq,sqliteSequence,fenceUntil:meta.fenceUntil,committed:meta.committed,transferPending:meta.transferPending,...(counts?{tableCounts,kvCount,kvBytes}:{})};
}
async function control(ctx,request,bridge) {
  if(!(await authorized(request)))return json({ok:false,error:'Forbidden'},403);
  const url=new URL(request.url);const route=url.pathname.slice(PREFIX.length);
  const mutating=['track-start','fence','unfence','track-stop','commit','prepare-transfer','verify-pages','object-fetch','object-rpc','self-test'].includes(route);
  if(request.method!==(mutating?'POST':'GET'))return json({ok:false,error:'Method not allowed'},405);
  const body=mutating?await request.json():{};
  const id=mutating?body.migrationId:url.searchParams.get('migrationId');
  // An object that has not migrated has no migration metadata. The trusted
  // bridge still reaches it through its original WfP namespace and storage.
  if(route==='object-fetch')return bridge('fetch',{request:decodedRequest(body.request),hop:body.hop});
  if(route==='object-rpc')return json({ok:true,value:encode(await bridge('rpc',{method:body.method,args:decode(body.args),hop:body.hop}))});
  if(typeof id!=='string'||!id||id.length>128)throw err('Missing migrationId',400);
  if(route==='self-test'){
    const identity={dispatchScriptName:DISPATCH_SCRIPT_NAME,className:url.searchParams.get('className'),objectId:url.searchParams.get('objectId'),migrationId:id};
    const response=await authorityRequest(ctx,'/__chiridion_migrate/live-probe',identity);
    if(!response.ok)throw err('Live authority binding self-test failed');
    const proof=await response.json();if(proof.app!==DISPATCH_SCRIPT_NAME||proof.authority!=='service-binding')throw err('Live authority binding identity mismatch');
    return json({ok:true,admissionDrain:true,kvTracking:true,rpcMethods:runtime(ctx).rpcMethods||[]});
  }
  if(route==='track-start') {
    const old=readMeta(ctx);
    if(old){if(old.migrationId!==id)throw err('Existing tracking session must be explicitly aborted');return json(await status(ctx,await checkedMeta(ctx,id),false));}
    if(body.force!==true)throw err('Fresh tracking requires force:true',400);
    const reserved=ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name GLOB '__chiridion_*'").toArray();
    if(reserved.length)throw err('Reserved migration schema name already exists');
    const objects=schema(ctx),tables=tableMetas(ctx,objects),fingerprint=await hash(JSON.stringify(objects));
    ctx.storage.transactionSync(()=>{
      if(readMeta(ctx))throw err('Tracking session changed');
      if(JSON.stringify(schema(ctx))!==JSON.stringify(objects))throw err('Schema changed during tracking setup');
      ctx.storage.sql.exec('CREATE TABLE '+quote(META)+'(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)');
      ctx.storage.sql.exec('CREATE TABLE '+quote(LOG)+'(seq INTEGER PRIMARY KEY AUTOINCREMENT,tbl TEXT NOT NULL,key TEXT NOT NULL,op TEXT NOT NULL,was_present INTEGER NOT NULL)');
      ctx.storage.sql.exec('CREATE TABLE '+quote(KVLOG)+'(seq INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT NOT NULL,was_present INTEGER NOT NULL,was_bytes INTEGER NOT NULL)');
      const tableCounts=Object.fromEntries(tables.map(t=>[t.name,Number(ctx.storage.sql.exec('SELECT count(*) AS n FROM '+quote(t.name)).one().n)]));
      for(let n=0;n<tables.length;n++){
        const t=tables[n];
        // SQLite REPLACE silently deletes unique-conflicting rows when recursive
        // triggers are off. Log those old keys BEFORE the operation, without
        // changing the customer's recursive_triggers setting or trigger behavior.
        const unique=ctx.storage.sql.exec('PRAGMA index_list('+quote(t.name)+')').toArray().filter(i=>Number(i.unique));
        const predicates=[];
        for(const idx of unique){
          const cols=ctx.storage.sql.exec('PRAGMA index_xinfo('+quote(idx.name)+')').toArray().filter(c=>Number(c.key));
          if(Number(idx.partial)||cols.some(c=>Number(c.cid)<0))throw err('Partial or expression unique indexes require a custom migration: '+idx.name);
          predicates.push('('+cols.map(c=>quote(c.name)+' COLLATE '+quote(c.coll||'BINARY')+' = NEW.'+quote(c.name)).join(' AND ')+')');
        }
        // INTEGER PRIMARY KEY has no index_list entry. Explicitly include the
        // row key in conflict capture (NEW.rowid=-1 before auto-allocation is
        // harmless: accounting later observes the same untouched -1 key).
        const matchingNew='('+t.keyColumns.map(c=>quote(c)+' = NEW.'+quote(c)).join(' AND ')+')';
        predicates.push(matchingNew);
        if(t.physicalRowidAlias)predicates.push('('+quote(t.physicalRowidAlias)+' = NEW.'+quote(t.physicalRowidAlias)+')');
        for(const op of ['INSERT','UPDATE'])ctx.storage.sql.exec(
          'CREATE TRIGGER '+quote(TRIGGER_PREFIX+n+'_BEFORE_'+op)+' BEFORE '+op+' ON '+quote(t.name)+' BEGIN '+
          (op==='UPDATE'?'INSERT INTO '+quote(LOG)+'(tbl,key,op,was_present) VALUES('+literal(t.name)+','+keyExpr(t,'OLD.')+",'UPDATE',1); ":'')+
          'INSERT INTO '+quote(LOG)+'(tbl,key,op,was_present) VALUES('+literal(t.name)+','+keyExpr(t,'NEW.')+','+literal(op)+',EXISTS(SELECT 1 FROM '+quote(t.name)+' WHERE '+matchingNew+')); '+
          'INSERT INTO '+quote(LOG)+'(tbl,key,op,was_present) SELECT '+literal(t.name)+','+keyExpr(t)+",'DELETE',1 FROM "+quote(t.name)+' WHERE '+predicates.join(' OR ')+'; END');
        ctx.storage.sql.exec('CREATE TRIGGER '+quote(TRIGGER_PREFIX+n+'_BEFORE_DELETE')+' BEFORE DELETE ON '+quote(t.name)+' BEGIN INSERT INTO '+quote(LOG)+'(tbl,key,op,was_present) VALUES('+literal(t.name)+','+keyExpr(t,'OLD.')+",'DELETE',1); END");
        for(const [op,refs] of [['INSERT',['NEW']],['DELETE',['OLD']],['UPDATE',['OLD','NEW']]]){
          const inserts=refs.map(ref=>'INSERT INTO '+quote(LOG)+'(tbl,key,op,was_present) VALUES('+literal(t.name)+','+keyExpr(t,ref+'.')+','+literal(op)+','+(ref==='OLD'?'1':'0')+');').join(' ');
          ctx.storage.sql.exec('CREATE TRIGGER '+quote(TRIGGER_PREFIX+n+'_'+op)+' AFTER '+op+' ON '+quote(t.name)+' BEGIN '+inserts+' END');
        }
      }
      const trackingTriggers=ctx.storage.sql.exec("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB '__chiridion_live_*' ORDER BY name").toArray();
      writeMeta(ctx,{migrationId:id,className:url.searchParams.get('className'),objectId:url.searchParams.get('objectId'),schema:objects,tables,trackingTriggers,schemaFingerprint:fingerprint,...userVersion(ctx),fenceUntil:0,committed:false,transferPending:false,countSeq:0,tableCounts,pendingAlarmMs:runtime(ctx).pendingAlarmMs||null,kvCount:0,kvBytes:0,kvCountSeq:0,kvMeasured:false});
    });
    return json(await status(ctx,readMeta(ctx),false));
  }
  // Abort is allowed even after a schema change, so tracking never traps the app.
  if(route==='track-stop'){
    let meta=readMeta(ctx);if(!meta)return json({ok:true});if(meta.migrationId!==id)throw err('Migration session does not match');
    if(meta.transferPending){await reconcileOwnership(ctx,false,true);meta=readMeta(ctx);if(meta?.transferPending)throw err('Pending transfer cannot be aborted before its authoritative decision');}
    if(meta.committed)throw err('Committed source cannot be restored automatically');
    ctx.storage.transactionSync(()=>{
      for(const t of meta.trackingTriggers)ctx.storage.sql.exec('DROP TRIGGER IF EXISTS '+quote(t.name));
      ctx.storage.sql.exec('DROP TABLE IF EXISTS '+quote(LOG));ctx.storage.sql.exec('DROP TABLE IF EXISTS '+quote(KVLOG));ctx.storage.sql.exec('DROP TABLE IF EXISTS '+quote(META));
    });runtime(ctx).meta=null;releaseGate(ctx);return json({ok:true});
  }
  if(route==='unfence'){
    let meta=readMeta(ctx);if(!meta||meta.migrationId!==id)throw err('Migration session does not match');
    if(meta.transferPending){await reconcileOwnership(ctx,false,true);meta=readMeta(ctx);if(meta.transferPending)throw err('Pending transfer must be resolved before unfencing');}
    if(meta.committed)throw err('Committed source must remain fenced');meta.fenceUntil=0;writeMeta(ctx,meta);releaseGate(ctx);return json({ok:true});
  }
  const meta=await checkedMeta(ctx,id);
  if(route==='status')return json(await status(ctx,meta,url.searchParams.get('counts')==='1'));
  if(route==='fence'){
    const ttl=Number(body.ttlMs??MAX_FENCE_MS);if(!Number.isFinite(ttl)||ttl<=0||ttl>MAX_FENCE_MS)throw err('Fence exceeds 5000ms bound',400);
    if(meta.committed||meta.transferPending)throw err('Source ownership transfer already started');
    if(meta.fenceUntil>Date.now())throw err('A live fence is already active');
    if(ctx.getWebSockets().length)throw err('Live WebSockets require a forwarding handoff; refusing fence');
    const probe=await authorityRequest(ctx,'/__chiridion_migrate/live-probe',ownershipIdentity(meta));
    if(!probe.ok)throw err('Live authority binding preflight failed');
    const proof=await probe.json();if(proof.app!==DISPATCH_SCRIPT_NAME||proof.authority!=='service-binding')throw err('Live authority binding identity mismatch');
    if(!meta.kvMeasured)throw err('KV must be measured before fencing');
    const drainTimeout=Number(body.drainTimeoutMs??MAX_FENCE_MS);if(!Number.isFinite(drainTimeout)||drainTimeout<=0||drainTimeout>MAX_FENCE_MS)throw err('Invalid admission drain timeout',400);
    await closeAndDrain(ctx,drainTimeout);
    try{
      meta.fenceUntil=Date.now()+ttl;writeMeta(ctx,meta);releaseGate(ctx);
      await ctx.storage.sync();
      if(meta.fenceUntil<=Date.now())throw err('Fence expired while flushing prior writes');
      return json(await status(ctx,meta,true));
    }catch(error){meta.fenceUntil=0;writeMeta(ctx,meta);releaseGate(ctx);throw error;}
  }
  if(route==='prepare-transfer'){
    if(!OWNERSHIP_AUTHORITY_URL)throw err('Live ownership authority is not configured');
    if(meta.committed)return json({ok:true,committed:true});
    if(meta.fenceUntil<=Date.now())throw err('Ownership transfer requires a live fence');
    if(!meta.className||!meta.objectId)throw err('Tracking identity is missing');
    meta.transferPending=true;writeMeta(ctx,meta);await ctx.storage.sync();
    return json({ok:true,fenceUntil:meta.fenceUntil});
  }
  if(route==='commit'){
    if(!meta.committed)await reconcileOwnership(ctx,true);
    return json({ok:true,committed:true});
  }
  if(route==='snapshot-page') {
    const t=meta.tables.find(t=>t.name===url.searchParams.get('table'));if(!t)throw err('Unknown table',400);
    const after=url.searchParams.has('after')?JSON.parse(url.searchParams.get('after')):null;
    const limit=Math.max(1,Math.min(10000,Number(url.searchParams.get('limit')||10000)));
    if(!Number.isInteger(limit))throw err('Invalid limit',400);
    const query='SELECT '+rowColumns(t)+' FROM '+quote(t.name)+(after?' WHERE '+keyWhere(t,after,'>'):'')+' ORDER BY '+orderedKeys(t).join(',')+' LIMIT ?';
    const rows=[];let bytes=0,done=true;
    for(const tuple of ctx.storage.sql.exec(query,...(after?keyBindings(after):[]),limit+1).raw()){
      const row=decodedRow(t,tuple);const size=new TextEncoder().encode(JSON.stringify(row)).byteLength;
      if(size>MAX_BYTES)throw err('Single row exceeds bounded page size');
      if(rows.length>=limit||bytes+size>MAX_BYTES){done=false;break;}rows.push(row);bytes+=size;
    }
    const latestSeq=latestSequence(ctx);
    return json({ok:true,table:t.name,rows,nextCursor:rows.length?rows[rows.length-1].key:null,done,latestSeq,pageDigest:await hash(JSON.stringify(rows))});
  }
  if(route==='verify-pages'){
    if(!Array.isArray(body.pages)||!body.pages.length||body.pages.length>64)throw err('Invalid page receipts',400);
    const after=body.afterSeq===undefined?latestSequence(ctx):Number(body.afterSeq),limit=Math.max(1,Math.min(10000,Number(body.limit||1024)));
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit))throw err('Invalid receipt cursor',400);
    const captured=captureChanges(ctx,meta,after,10000),pages=[];let totalBytes=captured.bytes;
    if(captured.done)for(const receipt of body.pages){
      const t=meta.tables.find(t=>t.name===receipt.table);if(!t)throw err('Unknown receipt table',400);
      const lower=receipt.after??receipt.lower,predicates=[],bindings=[];
      if(lower!==null){predicates.push(keyWhere(t,lower,'>'));bindings.push(...keyBindings(lower));}
      if(receipt.upper!==null){predicates.push(keyWhere(t,receipt.upper,'<='));bindings.push(...keyBindings(receipt.upper));}
      const rows=[];let done=true;
      for(const tuple of ctx.storage.sql.exec('SELECT '+rowColumns(t)+' FROM '+quote(t.name)+(predicates.length?' WHERE '+predicates.join(' AND '):'')+' ORDER BY '+orderedKeys(t).join(',')+' LIMIT ?',...bindings,limit+1).raw()){
        const row=decodedRow(t,tuple),size=new TextEncoder().encode(JSON.stringify(row)).byteLength;
        if(size>MAX_BYTES)throw err('Single row exceeds bounded verification size');
        if(rows.length>=limit||totalBytes+size>MAX_BYTES){done=false;break;}
        totalBytes+=size;rows.push(row);
      }
      if(!done&&!rows.length)break;
      const nextCursor=rows.length?rows[rows.length-1].key:lower;
      pages.push({id:receipt.id,rows,lower,upper:done?receipt.upper:nextCursor,nextCursor,done});
    }
    const receipts=await Promise.all(pages.map(async p=>({id:p.id,rowCount:p.rows.length,pageDigest:await hash(JSON.stringify(p.rows)),lower:p.lower,upper:p.upper,nextCursor:p.nextCursor,done:p.done})));
    return json({ok:true,changes:captured.changes,nextSeq:captured.nextSeq,latestSeq:captured.latestSeq,done:captured.done,pageDigest:await hash(JSON.stringify(captured.changes)),receipts});
  }
  if(route==='changes'){
    const after=Number(url.searchParams.get('afterSeq')||0),limit=Math.max(1,Math.min(10000,Number(url.searchParams.get('limit')||10000)));
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit))throw err('Invalid change cursor',400);
    const captured=captureChanges(ctx,meta,after,limit);
    return json({ok:true,changes:captured.changes,nextSeq:captured.nextSeq,latestSeq:captured.latestSeq,done:captured.done,pageDigest:await hash(JSON.stringify(captured.changes))});
  }
  if(route==='kv-page'){
    await settleKv(ctx);
    const after=url.searchParams.get('afterKey')||undefined,limit=Math.max(1,Math.min(1000,Number(url.searchParams.get('limit')||256)));
    if(!Number.isInteger(limit))throw err('Invalid KV page limit',400);
    const entries=[];let bytes=0,done=true;
    for(const [key,value] of ctx.storage.kv.list({...after?{startAfter:after}:{},limit:limit+1})){
      const entry={key,value:encode(value)},size=new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      if(size>MAX_BYTES)throw err('Single KV entry exceeds bounded page size');
      if(entries.length>=limit||bytes+size>MAX_BYTES){done=false;break;}entries.push(entry);bytes+=size;
    }
    const latestSeq=Number(ctx.storage.sql.exec('SELECT COALESCE(MAX(seq),0) AS seq FROM '+quote(KVLOG)).one().seq);
    return json({ok:true,entries,nextAfterKey:entries.length?entries[entries.length-1].key:null,done,latestSeq,pageDigest:await hash(JSON.stringify(entries))});
  }
  if(route==='kv-changes'||route==='kv-tail-stats'){
    await settleKv(ctx);
    const after=Number(url.searchParams.get('afterSeq')||0),limit=Math.max(1,Math.min(1000,Number(url.searchParams.get('limit')||256)));
    if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit))throw err('Invalid KV cursor',400);
    const latestSeq=Number(ctx.storage.sql.exec('SELECT COALESCE(MAX(seq),0) AS seq FROM '+quote(KVLOG)).one().seq);
    const changes=[],keys=new Set();let bytes=0,nextSeq=after;
    const query='SELECT seq,key FROM '+quote(KVLOG)+' WHERE seq>? ORDER BY seq'+(route==='kv-changes'?' LIMIT ?':'');
    for(const item of ctx.storage.sql.exec(query,...(route==='kv-changes'?[after,limit]:[after]))){
      const present=kvExists(ctx.storage,item.key),value=present?encode(ctx.storage.kv.get(item.key)):undefined;
      const change={seq:Number(item.seq),key:item.key,deleted:!present,...present?{value}:{}};
      const size=new TextEncoder().encode(JSON.stringify(change)).byteLength;
      if(route==='kv-tail-stats'){if(!keys.has(item.key)){keys.add(item.key);bytes+=size;}continue;}
      if(size>MAX_BYTES)throw err('Single KV change exceeds bounded page size');
      if(changes.length&&bytes+size>MAX_BYTES)break;changes.push(change);bytes+=size;nextSeq=Number(item.seq);
    }
    if(route==='kv-tail-stats')return json({ok:true,pendingCount:keys.size,pendingBytes:bytes,latestSeq});
    return json({ok:true,changes,nextSeq,latestSeq,done:nextSeq>=latestSeq,pageDigest:await hash(JSON.stringify(changes))});
  }
  return json({ok:false,error:'Unknown live route'},404);
}
async function safelyControl(ctx,request,bridge){try{return await control(ctx,request,bridge);}catch(e){return json({ok:false,error:e instanceof Error?e.message:String(e),name:e instanceof Error?e.name:'Error'},e.status||409);}}
function wrapClass(Base,className){
  if(typeof Base!=='function')throw new Error('Missing customer Durable Object class');
  const contexts=new WeakMap(),customers=new WeakMap(),constructorArgs=new WeakMap();
  function alarmPending(ctx,value){const state=runtime(ctx);state.pendingAlarmMs=value;const meta=readMeta(ctx);if(meta){meta.pendingAlarmMs=value;writeMeta(ctx,meta);}}
  async function invokeEvent(wrapper,name,args){
    const ctx=contexts.get(wrapper);if(name==='alarm'&&readMeta(ctx)?.committed)return;
    if(name==='alarm')alarmPending(ctx,runtime(ctx).pendingAlarmMs||Date.now());
    const release=await admission(ctx);if(!release)return;
    try{const instance=customer(wrapper);const result=await instance[name](...args);if(name==='alarm')alarmPending(ctx,null);return result;}
    finally{release();}
  }
  async function invoke(wrapper,kind,payload){
    const ctx=contexts.get(wrapper);
    if(kind==='rpc'&&(typeof payload.method!=='string'||['constructor','fetch','alarm','__proto__','prototype'].includes(payload.method)||payload.method.startsWith('webSocket')||Object.hasOwn(Object.prototype,payload.method)||!Array.isArray(payload.args)))throw err('Unsupported live RPC method',400);
    const release=await admission(ctx);
    if(!release){
      if(kind==='fetch')return forwardOwned(ctx,'fetch',{request:await encodedRequest(payload.request),hop:payload.hop??Number(payload.request.headers.get('x-chiridion-live-forward')||0)});
      return forwardOwned(ctx,'rpc',{method:payload.method,args:encode(payload.args),hop:payload.hop});
    }
    let streaming=false;
    try{
      const instance=customer(wrapper);
      let result;
      if(kind==='fetch')result=await instance.fetch(payload.request);
      else{const method=instance[payload.method];if(typeof method!=='function')throw err('Missing live RPC method',404);result=await method.apply(instance,payload.args);}
      const stream=result instanceof Response?result.body:result instanceof ReadableStream?result:null;
      if(stream){
        const {readable,writable}=new TransformStream();streaming=true;stream.pipeTo(writable).then(release,release);
        return result instanceof Response?new Response(readable,result):readable;
      }
      return result;
    }finally{if(!streaming)release();}
  }
  function customer(wrapper){
    let instance=customers.get(wrapper);if(instance)return instance;
    const ctx=contexts.get(wrapper);assertWritable(ctx);
    const [native,env]=constructorArgs.get(wrapper);instance=new Base(native,env);customers.set(wrapper,instance);
    // Class-field RPC methods are properties of the real customer instance.
    // Preserve their receiver too; a pending restart need not instantiate the
    // customer merely to discover them (unknown RPCs safely refuse).
    for(const name of Object.getOwnPropertyNames(instance)){
      if(name==='fetch'||name==='constructor'||Object.hasOwn(wrapper,name))continue;
      const descriptor=Object.getOwnPropertyDescriptor(instance,name);
      if(!descriptor)continue;
      if(typeof descriptor.value==='function'){
        // Native DO RPC excludes methods shadowed by instance fields. Keep the
        // exported receiver method on its prototype; the real field remains on
        // the private customer receiver where its arrow binding is preserved.
        if(typeof Wrapped.prototype[name]!=='function')Object.defineProperty(Wrapped.prototype,name,{configurable:true,value:function(...args){return name==='alarm'||name.startsWith('webSocket')?invokeEvent(this,name,args):invoke(this,'rpc',{method:name,args});}});
      }
      else Object.defineProperty(wrapper,name,{configurable:true,enumerable:descriptor.enumerable,get:function(){assertWritable(ctx);return instance[name];},...(descriptor.writable||descriptor.set?{set:function(value){assertWritable(ctx);instance[name]=value;}}:{})});
    }
    return instance;
  }
  class Wrapped extends LiveDurableObject {
    constructor(ctx,env){
      const prepared=prepareContext(ctx,env);super(prepared.native,env);
      contexts.set(this,prepared.control);constructorArgs.set(this,[prepared.native,env]);
      runtime(prepared.control).rpcMethods=[...names];
      // Never run customer constructor writes before a crashed handoff has been
      // reconciled. Signed control requests must remain available after eviction.
      const meta=readMeta(prepared.control);
      if(!meta||(!meta.committed&&!meta.transferPending&&meta.fenceUntil<=Date.now()))customer(this);
    }
    async fetch(request){
      const ctx=contexts.get(this);
      if(new URL(request.url).pathname.startsWith(PREFIX))return safelyControl(ctx,request,(kind,payload)=>invoke(this,kind,payload));
      return invoke(this,'fetch',{request});
    }
  }
  // Composition is deliberate: subclass super() would execute arbitrary
  // constructor writes before durable ownership could be checked after restart.
  // Actual customer methods still receive their original private-field receiver.
  const names=new Set(EXTRA_RPC_METHODS);
  for(const match of String(Base).matchAll(/(?:^|[^#.$\\w])([A-Za-z_$][\\w$]*)\\s*=\\s*(?:async\\s*)?(?:function\\b|(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>)/g))names.add(match[1]);
  for(let p=Base.prototype;p&&p!==Object.prototype;p=Object.getPrototypeOf(p))for(const n of Object.getOwnPropertyNames(p))names.add(n);
  for(const name of names){if(['constructor','fetch','ctx','env'].includes(name))continue;
    let descriptor;for(let p=Base.prototype;p&&!descriptor;p=Object.getPrototypeOf(p))descriptor=Object.getOwnPropertyDescriptor(p,name);
    if(!descriptor){Object.defineProperty(Wrapped.prototype,name,{configurable:true,value:function(...args){return invoke(this,'rpc',{method:name,args});}});continue;}
    if(descriptor.get||descriptor.set){
      Object.defineProperty(Wrapped.prototype,name,{configurable:true,...(descriptor.get?{get:function(){assertWritable(contexts.get(this));return descriptor.get.call(customer(this));}}:{}),...(descriptor.set?{set:function(value){assertWritable(contexts.get(this));return descriptor.set.call(customer(this),value);}}:{})});continue;
    }
    if(typeof descriptor.value!=='function')continue;
    Object.defineProperty(Wrapped.prototype,name,{configurable:true,writable:true,value:async function(...args){
      if(name==='alarm'){
        // The destination owns the copied alarm. Acknowledge a stale source
        // delivery without invoking tenant code or scheduling duplicate work.
        return invokeEvent(this,name,args);
      }
      if(name.startsWith('webSocket'))return invokeEvent(this,name,args);
      return invoke(this,'rpc',{method:name,args});
    }});
  }
  return Wrapped;
}
async function routeLive(request,env){
  if(!(await authorized(request)))return json({ok:false,error:'Forbidden'},403);
  const url=new URL(request.url),className=url.searchParams.get('className'),objectId=url.searchParams.get('objectId');
  const entry=Object.entries(BINDING_MAP).find(([,c])=>c===className);if(!entry||!objectId)return json({ok:false,error:'Missing className or objectId'},400);
  const ns=env[entry[0]],id=objectId.startsWith('name:')?ns.idFromName(objectId.slice(5)):/^[0-9a-f]{64}$/i.test(objectId)?ns.idFromString(objectId):ns.idFromName(objectId);
  return ns.get(id).fetch(request);
}
${classExports}
const Original=Customer.default;
const WrappedDefault=typeof Original==='function'?class extends Original {
  fetch(request){return new URL(request.url).pathname.startsWith(PREFIX)?routeLive(request,this.env):super.fetch(request);}
}:new Proxy(Original,{get(target,key,receiver){if(key==='fetch')return (request,env,ctx)=>new URL(request.url).pathname.startsWith(PREFIX)?routeLive(request,env):target.fetch.call(target,request,env,ctx);return Reflect.get(target,key,receiver);}});
export default WrappedDefault;
`;
}
