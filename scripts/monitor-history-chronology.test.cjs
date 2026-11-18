const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readOdimMonitorHistory } = require('../dist/services/odim-modern-monitor/monitor-history');
const db = new DatabaseSync(':memory:');
db.function('REGEXP', (pattern, value) => Number(new RegExp(pattern).test(String(value))));
db.function('TIMESTAMPDIFF', (_unit, start, end) => end == null ? null : (Date.parse(end) - Date.parse(start+'Z')) * 1000);
db.exec(`CREATE TABLE chats(id INTEGER,instance TEXT); CREATE TABLE internalchats(id INTEGER,instance TEXT,sector_id INTEGER);
CREATE TABLE messages(id INTEGER,instance TEXT,chat_id INTEGER,timestamp TEXT,sent_at TEXT,body TEXT,quoted_id INTEGER);
CREATE TABLE internalmessages(id INTEGER,instance TEXT,internalchat_id INTEGER,timestamp TEXT,body TEXT,quoted_id INTEGER);
INSERT INTO chats VALUES(1,'odim'),(2,'foreign'),(3,'odim');
INSERT INTO internalchats VALUES(1,'odim',2),(2,'foreign',2),(3,'nunes',2),(4,'nunes',3);`);
const base = 1794300000000;
const put = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)');
for (const [id, seconds, timestamp, quoted] of [[1,6,null,100],[2,2,null,null],[3,2,null,null],[4,5,null,2],[5,1,null,null],[6,3,String(base/1000+3),null],[7,4,'invalid',null]])
  put.run(id,'odim',1,timestamp ?? String(base + seconds*1000),new Date(base+seconds*1000).toISOString(),String(id),quoted);
put.run(100,'foreign',2,String(base+9000),new Date(base+9000).toISOString(),'foreign',null);
put.run(101,'odim',3,String(base+10000),new Date(base+10000).toISOString(),'other chat',null);
db.prepare('INSERT INTO internalmessages VALUES(?,?,?,?,?,?)').run(1,'odim',1,String(base+2000),'second',null);
db.prepare('INSERT INTO internalmessages VALUES(?,?,?,?,?,?)').run(2,'odim',1,String(base/1000+1),'first',null);
const queries = [];
const execute = async (sql,...params) => {
  queries.push(sql);
  return db.prepare(sql.replace(/TIMESTAMPDIFF\(MICROSECOND,/g,"TIMESTAMPDIFF('MICROSECOND',")).all(...params);
};
const session = { instance:'odim', role:'ADMIN', userId:9 };
(async()=>{
  const pages = [];
  let beforeId;
  do {
    const page = await readOdimMonitorHistory(execute,session,{type:'wpp',id:1,limit:2,...(beforeId == null ? {} : {beforeId})});
    pages.push(page);
    beforeId = page.nextCursor;
  } while (beforeId !== null);
  assert.deepEqual(pages.map(page=>page.messages.map(message=>message.id)),[[4,1],[6,7],[2,3],[5]]);
  assert.deepEqual(pages.map(page=>page.nextCursor),[4,6,2,null]);
  assert.deepEqual(pages[0].quotedMessages.map(message=>message.id),[2]);
  assert.equal(new Set(pages.flatMap(page=>page.messages.map(message=>message.id))).size,7);
  for (const id of [100,101,999]) {
    const page = await readOdimMonitorHistory(execute,session,{type:'wpp',id:1,beforeId:id});
    assert.deepEqual(page,{messages:[],quotedMessages:[],nextCursor:null});
  }
  const internal = await readOdimMonitorHistory(execute,session,{type:'internal',id:1,limit:1});
  assert.deepEqual(internal.messages.map(message=>message.id),[1]);
  const older = await readOdimMonitorHistory(execute,session,{type:'internal',id:1,limit:1,beforeId:internal.nextCursor});
  assert.deepEqual(older.messages.map(message=>message.id),[2]);
  assert.equal(older.nextCursor,null);

  const nunes = { ...session, instance: 'nunes', sectorId: 2 };
  db.prepare('INSERT INTO internalmessages VALUES(?,?,?,?,?,?)').run(3,'nunes',3,String(base),'same-sector',null);
  db.prepare('INSERT INTO internalmessages VALUES(?,?,?,?,?,?)').run(4,'nunes',4,String(base),'other-sector',null);
  const scoped = await readOdimMonitorHistory(execute,nunes,{type:'internal',id:3});
  assert.deepEqual(scoped.messages.map(message=>message.id),[3]);
  for (const id of [1,4]) {
    const count = queries.length;
    await assert.rejects(readOdimMonitorHistory(execute,nunes,{type:'internal',id}),/Conversa não encontrada/);
    assert.equal(queries.length,count+1,'Do not query messages in a denied conversation');
  }
  const unrestricted = await readOdimMonitorHistory(execute,{...nunes,sectorId:3},{type:'internal',id:3});
  assert.deepEqual(unrestricted.messages.map(message=>message.id),[3]);
  await assert.rejects(readOdimMonitorHistory(execute,session,{type:'wpp',id:2}),/Conversa não encontrada/);
  assert(queries.every(query=>query.startsWith('SELECT') && query.includes('MAX_EXECUTION_TIME(5000)')));
  console.log(JSON.stringify({passed:true,realSql:true,outOfInsertionOrder:true,eventTimeAndStableTie:true,secondsAndMillis:true,sentAtFallback:true,scopedCursorAndQuotes:true,readOnly:true}));
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>db.close());
