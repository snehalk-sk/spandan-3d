import store from './worker.mjs';
import seed from './generated.mjs';
let ready;
async function initialize(db) {
    await db.prepare('CREATE TABLE IF NOT EXISTS setup(version INTEGER PRIMARY KEY)').run();
    const done=()=>db.prepare('SELECT version FROM setup WHERE version=1').first();
    if(await done())return;
    const {statements,product,hero}=seed;
    const batch=statements.map(sql=>db.prepare(sql));
    batch[batch.length-3]=batch.at(-3).bind(product.id,JSON.stringify(product));
    batch[batch.length-2]=batch.at(-2).bind('home-hero',JSON.stringify(hero));
    try{await db.batch(batch)}catch(error){if(!await done())throw error}
}
export default {scheduled:store.scheduled,async fetch(request,env,ctx){
    if(new URL(request.url).pathname.startsWith('/api/')){
        ready??=initialize(env.DB).catch(e=>{ready=null;throw e});
        await ready;
    }
    return store.fetch(request,env,ctx);
}};

