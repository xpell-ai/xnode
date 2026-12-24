import {Client,Pool} from 'pg';
import assert from 'node:assert/strict';

// Capture driver submissions and independent server completions. Never retain text or binds.
let phase;
export const evidence = [];
export function authorize() { phase.auth++; }
const labels = [
  [/pg_terminate_backend/,'terminate'], [/^WITH gate/i,'live-gate'], [/^SELECT set_config/i,'session'], [/^SET /i,'read-only'],
  [/^BEGIN|^COMMIT|^ROLLBACK/i,'transaction'], [/pg_prepared_xacts/,'isolation'],
  [/pg_stat_activity/,'census'], [/pg_(try_)?advisory|pg_locks/,'ownership'],
  [/^SELECT count\(\*\)/i,'count'], [/^SELECT .* FROM .*"ep_[0-9a-f]+"/i,'records'],
  [/^SELECT .* FROM .*"e_[0-9a-f]+"/i,'records'],
  [/^SELECT .*pg_(attribute|index|trigger|class|namespace)|pg_get_/si,'catalog'],
  [/pg_roles|has_database_privilege/,'roles'], [/ep_store_instance|ep_restore_admission/,'recovery'],
  [/ep_entities/,'layout'], [/ep_fence/,'fence'], [/ep_store/,'store'], [/ep_migrations/,'ledger'],
  [/^SELECT .*_row_key/is,'records'], [/^SELECT/i,'select'], [/^INSERT/i,'seed'], [/^ALTER ROLE/i,'role-control'], [/^ALTER DATABASE/i,'db-control']
];
const original = Client.prototype.query;
Client.prototype.query = function(q,...rest) {
  if(phase) {
    const sql=(q.text??q).trim();
    const label=labels.find(([re])=>re.test(sql))?.[1]??sql.split(/\s/)[0].toUpperCase();
    phase.sql++;
    phase.purpose[label]=(phase.purpose[label]??0)+1;
  }
  return original.call(this,q,...rest);
};
const connect=Client.prototype.connect;
Client.prototype.connect=function(...args) {
  if(phase) phase.connects++;
  this.connection.on('commandComplete',event=>{
    if(!phase)return;
    const tag=event.text.split(' ')[0];
    phase.completed++;
    phase.tags[tag]=(phase.tags[tag]??0)+1;
  });
  this.connection.on('errorMessage',()=>{if(phase)phase.errors++});
  return connect.apply(this,args);
};
const borrow=Pool.prototype.connect;
Pool.prototype.connect=function(...args) {
  if(phase)phase.checkouts++;
  return borrow.apply(this,args);
};
export async function measure(name,action,warm=false) {
  assert.equal(phase,undefined);
  const m=phase={name,auth:0,sql:0,checkouts:0,connects:0,completed:0,errors:0,purpose:{},tags:{}};
  const start=performance.now();
  try {
    const result=await action();
    if(warm) {
      assert.equal(m.sql,m.completed);
      assert.equal(m.auth,1);
      assert.equal(m.checkouts,1);
      assert.equal(m.connects,0);
      if(name.startsWith('managed')) assert.equal(m.sql,1);
    }
    return result;
  } finally {
    m.ms=+(performance.now()-start).toFixed(3);
    evidence.push(m);phase=undefined;
  }
}
