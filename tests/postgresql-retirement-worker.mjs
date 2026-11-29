import { verifyPostgreSQLSourceRetirement, assertPostgreSQLSourceRetired } from '../dist/index.js';
try {
  const options=JSON.parse(process.env.XPELL_PG75_RETIREMENT);
  const proof=await verifyPostgreSQLSourceRetirement(options);
  await assertPostgreSQLSourceRetired(proof,options._source);
  process.send({ok:true,serializedProof:JSON.stringify(proof)});
} catch(e) { process.send({ok:false,code:e._code??'E_ACTOR'}); }
finally { process.disconnect(); }
