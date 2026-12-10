import {Client} from 'pg';
import {createPostgreSQLRuntime,_x,selectPostgreSQLRestoreTarget,admitPostgreSQLRestoredTarget} from '../dist/index.js';
import {XEntityManager} from '../dist/XEntityManager/XEntityManager.js';
const input=JSON.parse(process.env.XPELL_PG75_ACTOR),runtime=createPostgreSQLRuntime(input.config);
const manager=new XEntityManager({_provider_runtime_context:{_work_folder:'/private/tmp',_postgresql:runtime}});await _x.loadModuleAsync(manager);
for(const d of input.definitions){const r=await _x.execute({_module:'entity-manager',_op:'register',_params:{_app_id:'pg73',_env:'test',_entity:d}});if(!r._ok)throw Error('E_ACTOR_REGISTER');}
const owner=await manager.acquirePostgreSQLStoreOwner(input.readerOptions),pause=await owner.quiesce();
const sourceDB=input.selection._connection._database,targetDB=input.maintenance._connection._database;
const original=Client.prototype.query;let sourceArmed=false,targetArmed=false;
Client.prototype.query=async function(...args){const db=this.connectionParameters.database,sql=String(args[0]);if(db===sourceDB&&sql.includes('SET selected_target=$1'))sourceArmed=true;if(db===targetDB&&sql.includes("SET lifecycle='admitted'"))targetArmed=true;
 if(args[0]==='COMMIT'&&db===sourceDB&&sourceArmed&&input.point==='before_selection_commit')process.exit(81);
 if(args[0]==='COMMIT'&&db===targetDB&&targetArmed&&input.point==='before_target_commit')process.exit(84);
 const r=await original.apply(this,args);
 if(args[0]==='COMMIT'&&db===sourceDB&&sourceArmed&&input.point==='after_selection_commit')process.exit(82);
 if(args[0]==='COMMIT'&&db===targetDB&&targetArmed&&input.point==='after_target_commit')process.exit(83);
 return r;};
const proof=await selectPostgreSQLRestoreTarget({...input.selection,_target_owner:owner,_target_pause:pause});
await admitPostgreSQLRestoredTarget({...input.maintenance,_admission:proof,_authorize_target_admission:true});
throw Error('E_CRASH_POINT_NOT_REACHED');
