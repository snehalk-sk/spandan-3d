import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createHmac} from 'node:crypto';
import worker from './worker.mjs';
const file=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const {product}=JSON.parse(file('catalogue.json'));
const raw=new DatabaseSync(':memory:');
raw.exec(file('schema.sql'));
raw.prepare('INSERT INTO products VALUES(?,?)').run(product.id,JSON.stringify(product));
const DB={prepare(sql){
    const stmt=raw.prepare(sql);
    return {bind(...values){this.params=values;return this},params:[],
        first(){return stmt.get(...this.params)},all(){return {results:stmt.all(...this.params)}},
        run(){const r=stmt.run(...this.params);return {meta:{changes:r.changes,last_row_id:r.lastInsertRowid}}}};
},batch(stmts){return stmts.map(s=>s.run())}};
const env={DB,ADMIN_PASSWORD:crypto.randomUUID(),RAZORPAY_KEY_ID:'rzp_test_dummy123',RAZORPAY_KEY_SECRET:crypto.randomUUID()};
const origin='https://store.example';
async function call(path,body,admin=false,method=body?'POST':'GET'){
    const headers={Origin:origin};
    if(admin)headers.Authorization='Basic '+btoa('admin:'+env.ADMIN_PASSWORD);
    if(body&&!(body instanceof FormData)){headers['Content-Type']='application/json';body=JSON.stringify(body)}
    return worker.fetch(new Request(origin+'/api/'+path,{method,headers,body}),env);
}
test('catalogue and private data separation',async()=>{
    assert.equal((await call('orders')).status,403);
    assert.equal((await call('products')).status,403);
    assert.equal((await call('products/1',{},false,'PUT')).status,403);
    assert.equal((await (await call('products?public=1&limit=6')).json())[0].name,product.name);
    assert.equal((await (await call('products?public=1&id=1')).json())[0].price,499);
    const res=await call('products',{...product,published:false},true);
    assert.equal(res.status,200);
    assert.equal((await (await call('products?public=1')).json()).length,1);
    assert.equal((await (await call('products',undefined,true)).json()).length,2);
});
test('admin upload and media round trip',async()=>{
    const data=new FormData();
    data.append('mainImage',new File(['test'],'test.png',{type:'image/png'}));
    const {mainImage}=await (await call('products/upload',data,true)).json();
    assert.equal(await (await call(mainImage.slice(5))).text(),'test');
});
const order={customer:{firstName:'Test',address:'Test',city:'Pune',phone:'0000000000',pinCode:'411001'},items:[{id:1,quantity:1,color:product.colors[0]}],total:499};
test('reject stale totals and invalid variants',async()=>{
    assert.equal((await call('orders',{...order,total:1})).status,409);
    assert.equal((await call('orders',{...order,items:[{id:1,quantity:1,color:'invalid'}]})).status,400);
});
test('only a matching captured payment updates stock, once',async t=>{
    const r=await call('orders',order);
    const {order:{id}}=await r.json();
    t.mock.method(globalThis,'fetch',async url=>Response.json(url.endsWith('orders')?
        {id:'order_xyz',amount:49900,currency:'INR'}:{order_id:'order_xyz',amount:49900,currency:'INR',status:'captured'}));
    assert.equal((await call('razorpay/create-order',{orderId:id})).status,200);
    const proof={spandanOrderId:id,razorpay_order_id:'order_xyz',razorpay_payment_id:'pay_abc',razorpay_signature:'0'.repeat(64)};
    assert.equal((await call('razorpay/verify',proof)).status,403);
    proof.razorpay_signature=createHmac('sha256',env.RAZORPAY_KEY_SECRET).update('order_xyz|pay_abc').digest('hex');
    for(let i=0;i<2;i++)assert.equal((await (await call('razorpay/verify',proof)).json()).verified,true);
    assert.equal((await (await call('products?public=1')).json())[0].stock,product.stock-1);
});

test('configuration checks identify missing settings without returning credentials',async()=>{
    const config=(key,secret)=>worker.fetch(new Request(origin+'/api/razorpay/config'),{
        ...env,RAZORPAY_KEY_ID:key,RAZORPAY_KEY_SECRET:secret});
    const key=env.RAZORPAY_KEY_ID, secret=env.RAZORPAY_KEY_SECRET;
    for(const [id,value,issues] of [
        [undefined,undefined,['missing_key_id','missing_key_secret']],
        [' ',secret,['missing_key_id']],
        [key,' ',['missing_key_secret']],
        [secret,key,['invalid_key_id','invalid_key_secret']],
        [key,key,['invalid_key_secret']]
    ]){
        const response=await config(id,value);
        assert.equal(response.status,503);
        assert.deepEqual(await response.json(),{success:false,message:'Payments unavailable',issues});
    }
    assert.deepEqual(await (await config(' '+key+' ',secret+'\n')).json(),{success:true,keyId:key});
});
