/** Privileged importer for the opt-in live path; the legacy shim importer is unchanged. */
export const LIVE_MIGRATION_IMPORTER_FACET_SOURCE = `
import { DurableObject } from 'cloudflare:workers';
const STATE = '__chiridion_live_import_state';
const RECEIPTS = '__chiridion_live_page_receipts';
const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
function decode(v) {
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(decode);
  if (v.__t === 'undefined') return undefined;
  if (v.__t === 'obj') return Object.fromEntries(v.v.map(([k,x])=>[k,decode(x)]));
  if (v.__t === 'bi') return BigInt(v.v);
  if (v.__t === 'num') return v.v==='-0'?-0:Number(v.v);
  if (v.__t === 'date') return new Date(v.ms);
  if (v.__t === 'u8' || v.__t === 'ab') {const bytes=Uint8Array.from(atob(v.b64), c => c.charCodeAt(0));return v.__t==='ab'?bytes.buffer:bytes;}
  return Object.fromEntries(Object.entries(v).map(([k,x]) => [k,decode(x)]));
}
function encode(v) {
  if (v === null) return v;
  if (v === undefined) return {__t:'undefined'};
  if (typeof v === 'number' && (!Number.isFinite(v) || Object.is(v,-0))) return {__t:'num',v:Object.is(v,-0)?'-0':String(v)};
  if (typeof v === 'bigint') return {__t:'bi',v:String(v)};
  const isArrayBuffer=v instanceof ArrayBuffer;
  if (isArrayBuffer) v = new Uint8Array(v);
  if (v instanceof Uint8Array) {
    let s = ''; for(let i=0;i<v.length;i+=8192) s += String.fromCharCode(...v.subarray(i,i+8192));
    return {__t:isArrayBuffer?'ab':'u8',b64:btoa(s)};
  }
  if (v instanceof Date) return {__t:'date',ms:v.getTime()};
  if (Array.isArray(v)) {
    for(let i=0;i<v.length;i++) if(!(i in v)) throw Error('Unsupported sparse array');
    return v.map(encode);
  }
  if (typeof v === 'object') {
    if(Object.getPrototypeOf(v)!==Object.prototype&&Object.getPrototypeOf(v)!==null) throw Error('Unsupported KV object type');
    return {__t:'obj',v:Object.entries(v).map(([k,x])=>[k,encode(x)])};
  }
  return v;
}
async function digest(v) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(v)));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
function keyValue(cell) {
  if (cell.type === 'blob') return Uint8Array.from(String(cell.value).match(/../g) || [],c=>parseInt(c,16));
  if (cell.type === 'integer') {
    if (!/^-?[0-9]+$/.test(String(cell.value))) throw Error('Invalid integer key');
    return String(cell.value);
  }
  return cell.value;
}
function tableKeyColumns(table) { return table.hasRowid ? [table.rowidAlias || 'rowid'] : table.keyColumns; }
function placeholder(cell) { return cell.type === 'integer' ? 'CAST(? AS INTEGER)' : '?'; }
function where(table,key) { return tableKeyColumns(table).map((c,i)=>q(c)+' IS '+placeholder(key[i])).join(' AND '); }
function keyExpression(table) {
  return 'json_array('+tableKeyColumns(table).map(c=>{
    const x=q(c);
    return "json_object('type',typeof("+x+"),'value',CASE WHEN typeof("+x+")='blob' THEN hex("+x+") WHEN typeof("+x+")='integer' THEN CAST("+x+" AS TEXT) ELSE "+x+' END)';
  }).join(',')+')';
}
function physicalColumn(table){return table.physicalRowidAlias?',CAST('+q(table.physicalRowidAlias)+' AS TEXT)':'';}
function rowFromTuple(table,tuple){return {key:JSON.parse(tuple[0]),types:JSON.parse(tuple[1]),values:tuple.slice(2,2+table.columns.length).map(encode),...(table.physicalRowidAlias?{physicalRowid:String(tuple[2+table.columns.length])}:{})};}
function typeExpression(table){return 'json_array('+table.columns.map(c=>'typeof('+q(c)+')').join(',')+')';}
function read(sql, table, key) {
  const rows = [...sql.exec('SELECT '+keyExpression(table)+','+typeExpression(table)+','+table.columns.map(q).join(',')+physicalColumn(table)+' FROM '+q(table.name)+' WHERE '+where(table,key), ...key.map(keyValue)).raw()];
  if (!rows.length) return null;
  if (rows.length !== 1) throw Error('Non-unique migration key');
  return rowFromTuple(table,rows[0]);
}
function remove(sql,table,key) { sql.exec('DELETE FROM '+q(table.name)+' WHERE '+where(table,key),...key.map(keyValue)); }
function insert(sql,table,rows) {
  if (!rows.length) return;
  const physical=table.hasRowid?table.rowidAlias||'rowid':table.physicalRowidAlias;
  const columns = physical ? [physical,...table.columns] : table.columns;
  const width = columns.length;
  const perBatch = Math.max(1,Math.floor(100/width));
  for(let i=0;i<rows.length;i+=perBatch) {
    const batch=rows.slice(i,i+perBatch);
    const placeholders=batch.map(row=> '('+columns.map((_,j)=>{const type=physical?(j===0?'integer':row.types?.[j-1]):row.types?.[j];return type==='integer'?'CAST(? AS INTEGER)':type==='real'?'CAST(? AS REAL)':'?';}).join(',')+')').join(',');
    const params=batch.flatMap(row=>physical ? [table.hasRowid?keyValue(row.key[0]):row.physicalRowid,...row.values.map(decode)] : row.values.map(decode));
    sql.exec('INSERT OR REPLACE INTO '+q(table.name)+' ('+columns.map(q).join(',')+') VALUES '+placeholders,...params);
  }
}
function hasKv(kv,key){return [...kv.list({prefix:key,limit:1})].some(([found])=>found===key);}
function cellCompare(a,b,collation='BINARY') {
  const rank=v=>v.type==='null'?0:(v.type==='integer'||v.type==='real')?1:v.type==='text'?2:3;
  const ar=rank(a),br=rank(b);if(ar!==br)return ar-br;
  if(ar===0)return 0;
  if(ar===1){if(a.type==='integer'&&b.type==='integer'){const x=BigInt(a.value),y=BigInt(b.value);return x<y?-1:x>y?1:0;}const x=Number(a.value),y=Number(b.value);return x<y?-1:x>y?1:0;}
  let x=String(a.value),y=String(b.value);
  if(ar===2){if(collation==='NOCASE'){x=x.replace(/[A-Z]/g,c=>c.toLowerCase());y=y.replace(/[A-Z]/g,c=>c.toLowerCase());}else if(collation==='RTRIM'){x=x.replace(/ +$/,'');y=y.replace(/ +$/,'');}else if(collation!=='BINARY')throw Error('Unsupported receipt key collation');
    const enc=new TextEncoder();const ax=enc.encode(x),by=enc.encode(y);for(let i=0;i<Math.min(ax.length,by.length);i++)if(ax[i]!==by[i])return ax[i]-by[i];return ax.length-by.length;}
  return x<y?-1:x>y?1:0;
}
function compareKey(table,a,b){for(let i=0;i<a.length;i++){const c=cellCompare(a[i],b[i],table.keyCollations?.[i]);if(c)return c;}return 0;}
function contains(table,receipt,key){return(!receipt.lower||compareKey(table,key,receipt.lower)>0)&&(!receipt.upper||compareKey(table,key,receipt.upper)<=0);}
function readState(sql){const r=sql.exec('SELECT value FROM '+q(STATE)+' WHERE id=1').toArray()[0];return r?JSON.parse(r.value):{counts:null};}
function writeState(sql,state){sql.exec('INSERT OR REPLACE INTO '+q(STATE)+' VALUES(1,?)',JSON.stringify(state));}
function receiptRows(sql){return sql.exec('SELECT value FROM '+q(RECEIPTS)).toArray().map(r=>JSON.parse(r.value));}
function putReceipt(sql,r){sql.exec('INSERT OR REPLACE INTO '+q(RECEIPTS)+'(id,value) VALUES(?,?)',r.id,JSON.stringify(r));}
function dirty(sql,table,keys,external=false){if(!keys.length)return;for(const r of receiptRows(sql))if(r.table===table.name&&keys.some(k=>contains(table,r,k))){r.dirty=true;r.externalDirty=Boolean(r.externalDirty||external);putReceipt(sql,r);}}
function rangeRows(sql,table,receipt){
  const keys=tableKeyColumns(table),conditions=[],params=[];
  for(const [bound,op] of [[receipt.lower,'>'],[receipt.upper,'<=']])if(bound){conditions.push('('+keys.map(q).join(',')+') '+op+' ('+bound.map(placeholder).join(',')+')');params.push(...bound.map(keyValue));}
  const rows=[];let bytes=0;
  const statement='SELECT '+keyExpression(table)+','+typeExpression(table)+','+table.columns.map(q).join(',')+physicalColumn(table)+' FROM '+q(table.name)+(conditions.length?' WHERE '+conditions.join(' AND '):'')+' ORDER BY '+keys.map(q).join(',')+' LIMIT 10001';
  for(const tuple of sql.exec(statement,...params).raw()){
    const row=rowFromTuple(table,tuple);bytes+=new TextEncoder().encode(JSON.stringify(row)).byteLength;
    if(rows.length>=10000||bytes>4*1024*1024)throw Error('Invalid bounded receipt chunk');rows.push(row);
  }return rows;
}
function conflictCount(sql,table,row){
  const conditions=[where(table,row.key)],params=[...row.key.map(keyValue)];
  if(table.physicalRowidAlias){conditions.push(q(table.physicalRowidAlias)+' = CAST(? AS INTEGER)');params.push(row.physicalRowid);}
  for(const idx of sql.exec('PRAGMA index_list('+q(table.name)+')'))if(Number(idx.unique)){
    const cols=sql.exec('PRAGMA index_xinfo('+q(idx.name)+')').toArray().filter(c=>Number(c.key));
    if(Number(idx.partial)||cols.some(c=>Number(c.cid)<0))throw Error('Unsupported unique index in live importer');
    conditions.push('('+cols.map(c=>q(c.name)+' COLLATE '+q(c.coll||'BINARY')+' = ?').join(' AND ')+')');
    params.push(...cols.map(c=>decode(row.values[table.columns.indexOf(c.name)])));
  }
  return Number(sql.exec('SELECT count(*) AS n FROM '+q(table.name)+' WHERE '+conditions.join(' OR '),...params).one().n);
}
export class ChiridionLiveImporterDO extends DurableObject {
  async fetch(request) {
    const action = new URL(request.url).pathname.split('/').pop();
    const body = await request.json();
    const sql = this.ctx.storage.sql;
    if (action === 'schema') {
      this.ctx.storage.transactionSync(()=> {
        sql.exec('PRAGMA defer_foreign_keys = ON');
        // A new migration starts from an empty destination, including objects from an older attempt.
        const objects=sql.exec("SELECT type,name FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '__cf_*' ORDER BY CASE type WHEN 'view' THEN 0 WHEN 'trigger' THEN 1 WHEN 'index' THEN 2 ELSE 3 END").toArray();
        for(const obj of objects) sql.exec('DROP '+String(obj.type).toUpperCase()+' IF EXISTS '+q(obj.name));
        for(const item of body.schema.filter(x=>x.type==='table')) sql.exec(item.sql);
        sql.exec('CREATE TABLE '+q(STATE)+'(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
        writeState(sql,{counts:null,kvCount:0});
        sql.exec('CREATE TABLE '+q(RECEIPTS)+'(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
      });
      // No customer KV is present in a fresh facet, but retries may have copied it.
      let cursor;
      do {
        const page = this.ctx.storage.kv.list({limit:128,...(cursor ? {startAfter:cursor}: {})});
        const keys = [...page].map(([key])=>key);
        for(const key of keys) this.ctx.storage.kv.delete(key);
        cursor=keys.length===128 ? keys[keys.length-1]:undefined;
      } while(cursor);
      return Response.json({ok:true});
    }
    if (action === 'rows') {
      let actual;
      this.ctx.storage.transactionSync(()=> {
        sql.exec('PRAGMA defer_foreign_keys = ON');
        const state=readState(sql);dirty(sql,body.table,body.rows.map(r=>r.key),!body.receipt);state.counts=null;
        insert(sql,body.table,body.rows);
        actual=body.rows.map(row=>read(sql,body.table,row.key));
        if(body.receipt){const old=sql.exec('SELECT value FROM '+q(RECEIPTS)+' WHERE id=?',body.receipt.id).toArray()[0];if(old){const prior=JSON.parse(old.value);if(prior.table!==body.receipt.table||JSON.stringify(prior.lower)!==JSON.stringify(body.receipt.lower))throw Error('Invalid duplicate live page receipt');}putReceipt(sql,{...body.receipt,dirty:false,externalDirty:false});}
        writeState(sql,state);
      });
      return Response.json({ok:true,pageDigest:await digest(actual),written:body.rows.length});
    }
    if (action === 'changes') {
      const tables = new Map(body.tables.map(t=>[t.name,t]));
      let actual;
      this.ctx.storage.transactionSync(()=> {
        sql.exec('PRAGMA defer_foreign_keys = ON');
        const state=readState(sql);
        if(!body.fenced)for(const table of body.tables)dirty(sql,table,body.changes.filter(c=>c.table===table.name).map(c=>c.key));
        // The source returns CURRENT rows. Apply all removals before insertions to allow key swaps.
        for(const change of body.changes) {
          const table=tables.get(change.table); if(!table) throw Error('Unknown migration table');
          if(state.counts&&read(sql,table,change.key))state.counts[table.name]--;
          remove(sql,table,change.key);
        }
        for(const change of body.changes) if(change.row){const table=tables.get(change.table);if(state.counts)state.counts[table.name]+=1-conflictCount(sql,table,change.row);insert(sql,table,[change.row]);}
        actual=body.changes.map(change=>({...change,row:read(sql,tables.get(change.table),change.key)}));
        writeState(sql,state);
      });
      return Response.json({ok:true,pageDigest:await digest(actual),written:body.changes.length});
    }
    if(action==='retire-receipts')return Response.json({ok:true}); // Retained for lossless retry; fenced writes skip receipt bookkeeping.
    if(action==='receipt-status')return Response.json({ok:true,dirty:receiptRows(sql).filter(r=>r.dirty).map(r=>r.id)});
    if(action==='verify-pages'){
      const results=[];
      for(const receipt of body.pages){const table=body.tables.find(t=>t.name===receipt.table);if(!table)throw Error('Unknown receipt table');const rows=rangeRows(sql,table,receipt);results.push({id:receipt.id,pageDigest:await digest(rows),rowCount:rows.length});}
      return Response.json({ok:true,receipts:results});
    }
    if(action==='receipt-verified'){
      for(const verified of body.receipts){const row=sql.exec('SELECT value FROM '+q(RECEIPTS)+' WHERE id=?',verified.id).toArray()[0];if(!row)throw Error('Missing live receipt');putReceipt(sql,{...JSON.parse(row.value),...verified,dirty:false,externalDirty:false});}
      if(body.clearSourceDirty)for(const r of receiptRows(sql))if(!r.externalDirty&&r.dirty){r.dirty=false;putReceipt(sql,r);}
      return Response.json({ok:true,externalDirty:receiptRows(sql).filter(r=>r.externalDirty).map(r=>r.id)});
    }
    if(action==='counts-cache'){
      const state=readState(sql);state.counts=Object.fromEntries(body.tables.map(t=>[t.name,Number(sql.exec('SELECT count(*) AS n FROM '+q(t.name)).one().n)]));writeState(sql,state);return Response.json({ok:true,tableCounts:state.counts});
    }
    if(action==='counts-cached'){
      const state=readState(sql);if(!state.counts)throw Error('Missing live count baseline');return Response.json({ok:true,tableCounts:state.counts,kvCount:state.kvCount});
    }
    if (action === 'clear-kv') {
      let after;
      for (;;) {
        const keys=[...this.ctx.storage.kv.list({limit:128,...(after ? {startAfter:after}: {})})].map(([key])=>key);
        if(!keys.length) break;
        for(const key of keys) this.ctx.storage.kv.delete(key);
        after=keys[keys.length-1];
      }
      const state=readState(sql);state.kvCount=0;writeState(sql,state);
      return Response.json({ok:true});
    }
    if (action === 'kv') {
      let actual;
      this.ctx.storage.transactionSync(()=>{
        const state=readState(sql);
        for(const entry of body.entries){if(!hasKv(this.ctx.storage.kv,entry.key))state.kvCount++;this.ctx.storage.kv.put(entry.key,decode(entry.value));}
        writeState(sql,state);
        actual=body.entries.map(entry=>({key:entry.key,value:encode(this.ctx.storage.kv.get(entry.key))}));
      });
      return Response.json({ok:true,pageDigest:await digest(actual),written:body.entries.length});
    }
    if(action==='kv-changes'){
      let actual;
      this.ctx.storage.transactionSync(()=>{
        const state=readState(sql),kv=this.ctx.storage.kv;
        for(const change of body.changes){
          const present=hasKv(kv,change.key);
          if(change.deleted){if(present){kv.delete(change.key);state.kvCount--;}}
          else{if(!present)state.kvCount++;kv.put(change.key,decode(change.value));}
        }
        writeState(sql,state);
        actual=body.changes.map(change=>hasKv(kv,change.key)?{seq:change.seq,key:change.key,deleted:false,value:encode(kv.get(change.key))}:{seq:change.seq,key:change.key,deleted:true});
      });
      return Response.json({ok:true,pageDigest:await digest(actual),written:body.changes.length});
    }
    if (action === 'scan') {
      const table=body.table, after=body.after;
      const limit=Math.max(1,Math.min(10000,Number(body.limit||10000)));
      const keys=tableKeyColumns(table);
      const condition=after?' WHERE ('+keys.map(q).join(',')+') > ('+after.map(placeholder).join(',')+')':'';
      const statement='SELECT '+keyExpression(table)+','+typeExpression(table)+','+table.columns.map(q).join(',')+physicalColumn(table)+' FROM '+q(table.name)+condition+' ORDER BY '+keys.map(q).join(',')+' LIMIT ?';
      const rows=[];let bytes=0,done=true;
      for(const tuple of sql.exec(statement,...(after?after.map(keyValue):[]),limit+1).raw()) {
        const row=rowFromTuple(table,tuple);
        const size=new TextEncoder().encode(JSON.stringify(row)).byteLength;
        if(size>4*1024*1024)throw Error('Single row exceeds bounded page size');
        if(rows.length>=limit||bytes+size>4*1024*1024){done=false;break;}
        rows.push(row);bytes+=size;
      }
      return Response.json({ok:true,nextCursor:rows.length?rows[rows.length-1].key:null,done,pageDigest:await digest(rows)});
    }
    if (action === 'counts') {
      const tableCounts=Object.fromEntries(body.tables.map(t=>[t.name,Number(sql.exec('SELECT count(*) AS n FROM '+q(t.name)).one().n)]));
      let cursor, kvCount=0;
      do {
        const page=this.ctx.storage.kv.list({limit:128,...(cursor ? {startAfter:cursor}: {})});
        const keys=[...page].map(([key])=>key); kvCount+=keys.length;
        cursor=keys.length===128 ? keys[keys.length-1] : undefined;
      } while(cursor);
      return Response.json({ok:true,tableCounts,kvCount});
    }
    if(action==='resume'){
      this.ctx.storage.transactionSync(()=>{
        for(const item of body.schema.filter(x=>x.type==='trigger'))sql.exec('DROP TRIGGER IF EXISTS '+q(item.name));
        sql.exec('CREATE TABLE IF NOT EXISTS '+q(STATE)+'(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
        sql.exec('CREATE TABLE IF NOT EXISTS '+q(RECEIPTS)+'(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
        for(const receipt of body.receipts)if(!sql.exec('SELECT 1 FROM '+q(RECEIPTS)+' WHERE id=?',receipt.id).toArray().length)putReceipt(sql,{...receipt,dirty:false,externalDirty:false});
        const state=readState(sql);state.counts=Object.fromEntries(body.tables.map(t=>[t.name,Number(sql.exec('SELECT count(*) AS n FROM '+q(t.name)).one().n)]));
        state.kvCount=0;let after;
        for(;;){const keys=[...this.ctx.storage.kv.list({limit:256,...(after?{startAfter:after}:{})})].map(([key])=>key);state.kvCount+=keys.length;if(keys.length<256)break;after=keys[keys.length-1];}
        writeState(sql,state);
      });return Response.json({ok:true});
    }
    if(action === 'prepare' || action === 'finalize') {
      this.ctx.storage.transactionSync(()=> {
        sql.exec('PRAGMA defer_foreign_keys = ON');
        const types=action==='prepare'?['index','view']:['trigger'];
        for(const item of body.schema.filter(x=>types.includes(x.type))) {
          if(!sql.exec('SELECT 1 FROM sqlite_master WHERE name=? AND type=?',item.name,item.type).toArray().length)sql.exec(item.sql);
        }
        if(action==='finalize'){
          for(const entry of body.sqliteSequence || []){sql.exec('DELETE FROM sqlite_sequence WHERE name=?',entry.name);sql.exec('INSERT OR REPLACE INTO sqlite_sequence(name,seq) VALUES(?,CAST(? AS INTEGER))',entry.name,entry.seq);}
          if(body.userVersion!==undefined){if(!Number.isInteger(body.userVersion)||body.userVersion < -2147483648||body.userVersion>2147483647)throw Error('Invalid SQLite user_version');sql.exec('PRAGMA user_version='+body.userVersion);}
          // Keep import metadata until ownership is acknowledged; a failed
          // commit can resume without recopying any customer data.
        }
      });
      return Response.json({ok:true});
    }
    return new Response('Unknown live importer action',{status:404});
  }
}
`;
