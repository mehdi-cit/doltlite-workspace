const {DatabaseSync}=require("@dolthub/doltlite");
const fs=require("fs"),os=require("os"),path=require("path");
const every=Number(process.argv[2]); const N=Number(process.argv[3]||3000);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"st-"));const f=path.join(dir,"a.db");
let db=new DatabaseSync(f);db.exec("create table t(id integer primary key, v text); insert into t values(1,'a')");db.prepare("select dolt_commit('-Am','x')").get();db.close();
(async()=>{
for(let i=0;i<N;i++){
  const c=new DatabaseSync(f);
  c.prepare("select count(*) c from t").all();
  c.close();
  await new Promise(r=>setImmediate(r));
  if(every>0 && i%every===0) Bun.gc(true);
}
console.log("done",every,N);
fs.rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:50});
})();
