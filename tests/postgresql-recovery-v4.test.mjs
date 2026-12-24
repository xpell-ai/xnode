import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Writable} from 'node:stream';
import {createHash,randomUUID} from 'node:crypto';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Client} from 'pg';
import {ownerFixture} from './postgresql-owner-fixture.mjs';
import {fixture} from './postgresql-fixture.mjs';
import {getPostgreSQLRuntime} from '../dist/XEntityManager/PostgreSQLRuntime.js';
import {MIGRATION_CHECKSUMS} from '../dist/XEntityManager/PostgreSQLSchema.js';
import {canonicalJSON} from '../dist/XEntityManager/PostgreSQLValues.js';
import {migratePostgreSQLStore,provisionPostgreSQLBackupRole,provisionPostgreSQLVerificationRole,inspectPostgreSQLSource,
 dumpPostgreSQLStore,restorePostgreSQLStore,provisionPostgreSQLRestoredRoles,retirePostgreSQLSource,
 selectPostgreSQLRestoreTarget,verifyPostgreSQLTargetAdmission,verifyPostgreSQLSourceRetirement,admitPostgreSQLRestoredTarget} from '../dist/index.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const tool=async name=>{const p=path.join(process.env.XPELL_PG_TEST_ARCHIVE_BIN ?? process.env.XPELL_PG_TEST_BIN,name);return {_path:p,_sha256:sha(await fs.readFile(p))};};
async function scratch(t,bytes){const root=await fs.mkdtemp(path.join(os.tmpdir(),'issue75-v4-'));await fs.chmod(root,0o700);const f=await fs.open(path.join(root,'plain'),'wx+',0o600);await fs.unlink(path.join(root,'plain'));await f.writeFile(bytes);await f.sync();t.after(async()=>{await f.close();await fs.rmdir(root);});return f;}
async function source(t){
 const f=await ownerFixture(t,{version:4,backup:true});
 await provisionPostgreSQLBackupRole({...f.maintenance,_backup_role:f.backupRole,_authorize_backup_role:true});
 await provisionPostgreSQLVerificationRole({...f.maintenance,_verification_role:f.verificationRole,_authorize_verification_role:true});
 const bound=await f.bind(),id=randomUUID();assert.equal((await bound.commit({_unit_id:randomUUID(),_records:[{_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:17}}]}))._ok,true);
 const pause=await f.owner.quiesce(),anchor=await inspectPostgreSQLSource({_connection:f.maintenance._connection,_owner:f.owner,_pause:pause});
 const chunks=[];await dumpPostgreSQLStore({_connection:{...f.maintenance._connection,_connection_string_env:f.backupEnv},_owner:f.owner,_pause:pause,_tool:await tool('pg_dump'),_output:new Writable({write(b,e,done){chunks.push(Buffer.from(b));done();}})});
 const bytes=Buffer.concat(chunks),archive=await scratch(t,bytes),origin={_source:anchor,_backup_id:randomUUID(),_archive_sha256:sha(bytes)};
 const authority={_connection:{...f.maintenance._connection,_connection_string_env:f.verificationEnv},_runtime_role:f.role,_owner_role:f.leaseRole};
 const maintenance={...authority,_connection:f.maintenance._connection};
 return {...f,pause,anchor,archive,origin,authority,sourceMaintenance:maintenance,retire:()=>retirePostgreSQLSource({...maintenance,_source:anchor,_origin:origin,_owner:f.owner,_pause:pause,_authorize_source_retirement:true})};
}
async function target(t,s,origin=s.origin){
 const f=await fixture(t,s.definitions,{uninitialized:true,nativeOwnerRole:true,nativeBackupRole:true,connection:{_expected_schema_version:4,_expected_store_id:s.anchor._store_id}});
 const receipt=await restorePostgreSQLStore({_connection:f.maintenance._connection,_tool:await tool('pg_restore'),_archive:s.archive,_archive_sha256:origin._archive_sha256,_authorize_empty_target:true});
 await provisionPostgreSQLRestoredRoles({...f.maintenance,_restore:receipt,_owner_role:f.leaseRole,_backup_role:f.backupRole,_origin:origin,_authorize_restored_roles:true});
 const config=structuredClone(f.runtimeOptions),runtime=f.runtime(config);
 const options={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:f.leaseEnv,_restore_verification_only:true,_entities:s.definitions.map(d=>({_entity:d._id,_unit_write:false,_ordinary_write:false}))};
 const owner=await getPostgreSQLRuntime(runtime).acquireStoreOwner(options,f.entities.map(e=>e._physical_identity));const pause=await owner.quiesce();
 const selection={...s.sourceMaintenance,_source:s.anchor,_target_connection:f.connection,_target_owner:owner,_target_pause:pause,_verification_authority:s.authority,_authorize_target_selection:true};
 return {...f,config,owner,pause,selection};
}
async function actor(t,f,s,changes={}){
 const options={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:f.leaseEnv,_restore_source:s.authority,_entities:s.options._entities,...changes};
 const child=fork(fileURLToPath(new URL('./postgresql-recovery-v4-worker.mjs',import.meta.url)),[],{env:{...process.env,XPELL_PG75_ACTOR:JSON.stringify({config:f.config,options,definitions:s.definitions})},stdio:['ignore','pipe','pipe','ipc']});
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});let r,logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);child.on('message',m=>r=m);const timer=setTimeout(()=>child.kill('SIGKILL'),30000);const code=await new Promise(resolve=>child.once('exit',resolve));clearTimeout(timer);assert.equal(code,0,logs);assert.ok(r);return r;
}
test('v4 migration preserves immutable v1-v3 checksums and quiesces an existing owner; precommit failure rolls back',async t=>{
 const f=await ownerFixture(t),c=await f.client('owner'),pause=await f.owner.quiesce(),before=(await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows;
 const input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let hit=false;Client.prototype.query=async function(...a){if(!hit&&this.connectionParameters.database===f.db&&String(a[0]).startsWith('CREATE TABLE "xpell73"."ep_restore_admission"')){hit=true;throw Error('SYNTHETIC_MIGRATION_ABORT');}return original.apply(this,a);};
 try{await assert.rejects(()=>migratePostgreSQLStore(input));}finally{Client.prototype.query=original;}
 assert.equal(hit,true);await f.owner.probe();assert.deepEqual((await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows,before);assert.equal((await c.query("SELECT to_regclass('xpell73.ep_store_instance') AS t")).rows[0].t,null);
 await migratePostgreSQLStore(input);assert.throws(()=>f.owner.assertOwned());const rows=(await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows;assert.deepEqual(rows.slice(0,3),before);assert.deepEqual(rows.map(r=>r.checksum),MIGRATION_CHECKSUMS.slice(1));
});
test('v4 two physical clones compete for one durable target; read-only quarantine, immutable selection, actual writes and restarts',async t=>{
 const s=await source(t),a=await target(t,s),b=await target(t,s);
 for(const f of [a,b]){const c=await f.client();const table=f.inventory._layouts[0]._table;assert.equal((await c.query('SELECT has_table_privilege(current_user,$1,\'INSERT,UPDATE,DELETE\') AS w',['xpell73."'+table+'"'])).rows[0].w,false);}
 await s.retire();const attempts=await Promise.allSettled([selectPostgreSQLRestoreTarget(a.selection),selectPostgreSQLRestoreTarget(b.selection)]);assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
 const winner=attempts[0].status==='fulfilled'?a:b,loser=winner===a?b:a,proof=attempts.find(r=>r.status==='fulfilled').value;
 await assert.rejects(()=>selectPostgreSQLRestoreTarget(loser.selection),e=>e._code==='E_ENTITY_POSTGRESQL_RESTORE_TARGET_SELECTED');
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...winner.selection,_connection:s.authority._connection}));
 await selectPostgreSQLRestoreTarget(winner.selection);await assert.rejects(()=>admitPostgreSQLRestoredTarget({...winner.maintenance,_admission:{},_authorize_target_admission:true}));
 await admitPostgreSQLRestoredTarget({...winner.maintenance,_admission:proof,_authorize_target_admission:true});
 const admin=await s.client('owner');await assert.rejects(()=>admin.query('UPDATE xpell73.ep_restore_admission SET selected_target=NULL,selection_provenance=NULL'),e=>e.code==='P0001');await assert.rejects(()=>admin.query('TRUNCATE xpell73.ep_restore_admission'),e=>e.code==='P0001');
 await winner.owner.close();await loser.owner.close();assert.equal((await actor(t,winner,s)).ok,true);assert.equal((await actor(t,loser,s)).ok,false);assert.equal((await actor(t,winner,s)).ok,true);
 const verifier=new Client({connectionString:process.env[s.verificationEnv],ssl:false});await verifier.connect();try{await assert.rejects(()=>verifier.query('UPDATE xpell73.ep_restore_admission SET selected_target=selected_target'),e=>e.code==='42501');}finally{await verifier.end();}
});
test('v4 lost selection COMMIT acknowledgement requires readback; alternate target and unavailability remain fenced',async t=>{
 const s=await source(t),a=await target(t,s);await s.retire();const original=Client.prototype.query;let lost=false,armed=false;Client.prototype.query=async function(...args){if(this.connectionParameters.database===s.db&&String(args[0]).includes('SET selected_target=$1'))armed=true;const r=await original.apply(this,args);if(armed&&!lost&&this.connectionParameters.database===s.db&&args[0]==='COMMIT'){lost=true;throw Error('SYNTHETIC_SELECTION_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>selectPostgreSQLRestoreTarget(a.selection),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);const proof=await verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.authority});await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await a.owner.close();
 assert.equal((await actor(t,a,s)).ok,true);const saved=process.env[s.verificationEnv];process.env[s.verificationEnv]=saved.replace(':'+process.env.XPELL_PG_TEST_PORT+'/',':58779/');try{assert.equal((await actor(t,a,s)).ok,false);}finally{process.env[s.verificationEnv]=saved;}
 assert.equal((await actor(t,a,s)).ok,true);
});

test('v4 metadata protection, primary constraints and read-role ACL changes fail closed',async t=>{
 const s=await source(t),c=await s.client('owner'),provider=()=>s.make(s.definitions[0],s.handle);
 for(const setting of ['DISABLE','ENABLE ALWAYS','ENABLE REPLICA']) {
  await c.query('ALTER TABLE xpell73.ep_restore_admission '+setting+' TRIGGER ep_recovery_guard');
  try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');}
 }
 await c.query('ALTER TABLE xpell73.ep_store_instance DROP CONSTRAINT ep_store_instance_pkey');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_store_instance ADD CONSTRAINT ep_store_instance_pkey PRIMARY KEY(singleton)');}
 await c.query('ALTER TABLE xpell73.ep_store_instance SET UNLOGGED');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_store_instance SET LOGGED');}
 await c.query('GRANT UPDATE ON xpell73.ep_restore_admission TO "'+s.role+'"');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('REVOKE UPDATE ON xpell73.ep_restore_admission FROM "'+s.role+'"');}
 await provider().init();
});

test('v4 unexpected quarantine writers, forged pauses and wrong backup provenance cannot select a target',async t=>{
 const s=await source(t),a=await target(t,s),c=await a.client('owner'),table=a.inventory._layouts[0]._table;await s.retire();
 await c.query('GRANT UPDATE ON xpell73."'+table+'" TO PUBLIC');
 try{await assert.rejects(()=>selectPostgreSQLRestoreTarget(a.selection),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');}finally{await c.query('REVOKE UPDATE ON xpell73."'+table+'" FROM PUBLIC');}
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...a.selection,_target_pause:{}}));
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...a.selection,_source:{...s.anchor,_incarnation:randomUUID()}}));
 assert.equal((await (await s.client('owner')).query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0].selected_target,null);await a.owner.probe();
});

test('v4 restart refuses altered target incarnation and regranted source writes; a maintenance URI is not a verifier',async t=>{
 const s=await source(t),a=await target(t,s);await s.retire();const proof=await selectPostgreSQLRestoreTarget(a.selection);await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await a.owner.close();
 await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.sourceMaintenance}),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');
 const c=await a.client('owner'),instance=(await c.query('SELECT incarnation FROM xpell73.ep_store_instance')).rows[0].incarnation,next=randomUUID();
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' DISABLE TRIGGER ep_recovery_guard');
 await c.query('UPDATE xpell73.ep_store_instance SET incarnation=$1',[next]);await c.query('UPDATE xpell73.ep_restore_admission SET source_incarnation=$1',[next]);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' ENABLE TRIGGER ep_recovery_guard');
 assert.equal((await actor(t,a,s)).ok,false);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' DISABLE TRIGGER ep_recovery_guard');
 await c.query('UPDATE xpell73.ep_store_instance SET incarnation=$1',[instance]);await c.query('UPDATE xpell73.ep_restore_admission SET source_incarnation=$1',[instance]);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' ENABLE TRIGGER ep_recovery_guard');
 const sc=await s.client('owner'),table=s.inventory._layouts[0]._table;await sc.query('GRANT UPDATE ON xpell73."'+table+'" TO "'+s.role+'"');
 try{assert.equal((await actor(t,a,s)).ok,false);}finally{await sc.query('REVOKE UPDATE ON xpell73."'+table+'" FROM "'+s.role+'"');}
 assert.equal((await actor(t,a,s)).ok,true);
});

test('v4 migration lost COMMIT acknowledgement is uncertain; readback identifies v4 without migration replay',async t=>{
 const f=await ownerFixture(t),pause=await f.owner.quiesce(),input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let armed=false,lost=false;Client.prototype.query=async function(...a){if(this.connectionParameters.database===f.db&&String(a[0]).includes('SET schema_version=4'))armed=true;const r=await original.apply(this,a);if(armed&&!lost&&this.connectionParameters.database===f.db&&a[0]==='COMMIT'){lost=true;throw Error('SYNTHETIC_MIGRATION_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>migratePostgreSQLStore(input),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);assert.throws(()=>f.owner.assertOwned());const c=await f.client('owner');assert.equal((await c.query('SELECT schema_version FROM xpell73.ep_store')).rows[0].schema_version,4);assert.equal((await c.query('SELECT count(*)::int AS n FROM xpell73.ep_migrations')).rows[0].n,4);
 await f.owner.close();const config=structuredClone(f.config);config._connections.primary._expected_schema_version=4;assert.equal((await actor(t,{...f,config},{...f,authority:undefined})).ok,true);
});

test('v4 real process death around selection and target COMMIT keeps zero-or-one writer and permits controlled same-target reconciliation',async t=>{
 for(const [point,exitCode] of [['before_selection_commit',81],['after_selection_commit',82],['before_target_commit',84],['after_target_commit',83]])await t.test(point,async t=>{
  const s=await source(t),a=await target(t,s);await s.retire();await a.owner.close();
  const readerOptions={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:a.leaseEnv,_restore_verification_only:true,_entities:s.definitions.map(d=>({_entity:d._id,_unit_write:false,_ordinary_write:false}))};
  const {_target_owner,_target_pause,...selection}=a.selection;
  const child=fork(fileURLToPath(new URL('./postgresql-recovery-v4-crash-worker.mjs',import.meta.url)),[],{env:{...process.env,XPELL_PG75_ACTOR:JSON.stringify({config:a.config,definitions:s.definitions,readerOptions,selection,maintenance:a.maintenance,point})},stdio:['ignore','pipe','pipe','ipc']});
  let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);const timer=setTimeout(()=>child.kill('SIGKILL'),30000);const code=await new Promise(r=>child.once('exit',r));clearTimeout(timer);assert.equal(code,exitCode,logs);
  const slot=(await (await s.client('owner')).query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0];
  if(point==='before_selection_commit'){assert.equal(slot.selected_target,null);await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.authority}));}
  else assert.notEqual(slot.selected_target,null);
  const ordinary=await actor(t,a,s);assert.equal(ordinary.ok,point==='after_target_commit');
  if(point!=='after_target_commit') {
   const runtime=a.runtime(a.config),reader=await getPostgreSQLRuntime(runtime).acquireStoreOwner(readerOptions,a.entities.map(e=>e._physical_identity)),pause=await reader.quiesce();
   const proof=await selectPostgreSQLRestoreTarget({...selection,_target_owner:reader,_target_pause:pause});await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await reader.close();
  }
  assert.equal((await actor(t,a,s)).ok,true);
 });
});

test('v4 uncertain migration stays uncertain when the old ownership session is also lost after COMMIT',async t=>{
 const f=await ownerFixture(t),pause=await f.owner.quiesce(),input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let armed=false,lost=false;Client.prototype.query=async function(...a){if(this.connectionParameters.database===f.db&&String(a[0]).includes('SET schema_version=4'))armed=true;const r=await original.apply(this,a);if(armed&&!lost&&this.connectionParameters.database===f.db&&a[0]==='COMMIT'){lost=true;await f.owner.close();throw Error('SYNTHETIC_COMMIT_AND_OWNER_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>migratePostgreSQLStore(input),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);assert.equal((await (await f.client('owner')).query('SELECT schema_version FROM xpell73.ep_store')).rows[0].schema_version,4);
});

test('v4 target admission cannot grant business writes to a different runtime role',async t=>{
 const s=await source(t),a=await target(t,s);await s.retire();const proof=await selectPostgreSQLRestoreTarget(a.selection);
 await assert.rejects(()=>admitPostgreSQLRestoredTarget({...a.maintenance,_runtime_role:a.backupRole,_admission:proof,_authorize_target_admission:true}),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');
 const c=await a.client('owner');assert.equal((await c.query('SELECT lifecycle FROM xpell73.ep_store_instance')).rows[0].lifecycle,'quarantined');
 await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});
});

test('v4 retirement pins the approved backup before selection and independently rechecks it on restart',async t=>{
 const s=await source(t),old=await target(t,s,{...s.origin,_backup_id:randomUUID()}),current=await target(t,s);
 const retirement={...s.sourceMaintenance,_source:s.anchor,_owner:s.owner,_pause:s.pause,_authorize_source_retirement:true};
 await assert.rejects(()=>retirePostgreSQLSource(retirement));
 await assert.rejects(()=>retirePostgreSQLSource({...retirement,_origin:{...s.origin,_source:{...s.anchor,_epoch:'2'}}}));
 await s.owner.probe();const c=await s.client('owner');assert.equal((await c.query('SELECT lifecycle FROM xpell73.ep_store_instance')).rows[0].lifecycle,'active');
 await s.retire();
 await assert.rejects(()=>selectPostgreSQLRestoreTarget(old.selection));
 assert.equal((await c.query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0].selected_target,null,'Rejected backup must not consume the immutable selection slot');
 const proof=await selectPostgreSQLRestoreTarget(current.selection);await admitPostgreSQLRestoredTarget({...current.maintenance,_admission:proof,_authorize_target_admission:true});
 await old.owner.close();await current.owner.close();assert.equal((await actor(t,current,s)).ok,true);
 const approved=(await c.query('SELECT source_anchor FROM xpell73.ep_restore_admission')).rows[0].source_anchor;
 assert.deepEqual(JSON.parse(approved),s.origin);
 for(const altered of [{...s.origin,_backup_id:randomUUID()},{...s.origin,_archive_sha256:'0'.repeat(64)},s.anchor]) {
  // Maintenance-only fault injection leaves the selected target/provenance
  // intact: restart must also check the independent retirement binding.
  await c.query('ALTER TABLE xpell73.ep_restore_admission DISABLE TRIGGER ep_recovery_guard');
  await c.query('UPDATE xpell73.ep_restore_admission SET source_anchor=$1',[canonicalJSON(altered)]);
  await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');
  try{
   if('_source' in altered)await verifyPostgreSQLSourceRetirement({...s.authority,_source:s.anchor});
   await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:current.connection,_source_authority:s.authority}));
   assert.equal((await actor(t,current,s)).ok,false);
  }finally{
   await c.query('ALTER TABLE xpell73.ep_restore_admission DISABLE TRIGGER ep_recovery_guard');
   await c.query('UPDATE xpell73.ep_restore_admission SET source_anchor=$1',[approved]);
   await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');
  }
 }
 assert.equal((await actor(t,current,s)).ok,true);
});
