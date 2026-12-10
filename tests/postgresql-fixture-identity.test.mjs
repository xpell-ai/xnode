import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Client} from 'pg';
import {fixture} from './postgresql-fixture.mjs';

test('Issue76 guard rejects foreign marker identities before creating a database or role',async t=>{
 const original=process.env.XPELL_PG_TEST_CLUSTER;
 const marker=JSON.parse(fs.readFileSync(path.join(path.dirname(original),'fixture-identity.json')));
 assert.equal(marker._purpose,'issue76-postgresql-qualification');
 const admin=new Client({host:marker.socket,port:marker.port,user:os.userInfo().username,database:'postgres',ssl:false});
 await admin.connect();t.after(()=>admin.end());
 const inventory=async()=>(await admin.query("SELECT datname AS name FROM pg_database WHERE datname LIKE 'ep73_%' UNION ALL SELECT rolname FROM pg_roles WHERE rolname ~ '^ep(73|75)_' ORDER BY name")).rows;
 const before=await inventory();
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'issue-76-guard-')),cluster=path.join(root,'data');fs.mkdirSync(cluster);
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const pid=fs.readFileSync(path.join(original,'postmaster.pid'),'utf8').split('\n');pid[1]=cluster;fs.writeFileSync(path.join(cluster,'postmaster.pid'),pid.join('\n'));
 process.env.XPELL_PG_TEST_CLUSTER=cluster;
 try {
  await assert.rejects(()=>fixture(t));
  for(const change of [{},{_purpose:'foreign'},{_version:0},{cluster:original},{port:marker.port+1},{socket:'/foreign'},
    {pid:marker.pid+1},{binary_sha256:'0'.repeat(64)},{version:'postgres (PostgreSQL) 17.11'}]) {
   fs.writeFileSync(path.join(root,'fixture-identity.json'),JSON.stringify({...marker,cluster,...change}));
   await assert.rejects(()=>fixture(t));assert.deepEqual(await inventory(),before);
  }
 }finally{process.env.XPELL_PG_TEST_CLUSTER=original;}
 assert.deepEqual(await inventory(),before);
});

test('Issue76 exact real cluster identity permits a disposable provider round trip and cleanup',async t=>{
 const f=await fixture(t),p=f.make();await p.init();
 const row=await p.add({name:'issue76-guard-positive',score:76});
 assert.equal((await p.get(row._id)).name,'issue76-guard-positive');
 assert.equal(await p.count(),1);
});
