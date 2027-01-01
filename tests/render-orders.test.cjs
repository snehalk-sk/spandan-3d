const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const access=require('../server/access');
const register=require('../server/razorpay-routes');
const {validProof,validPayment,priceItems}=register;
test('private data and writes require login, checkout remains public',()=>{
 const old=process.env.ADMIN_PASSWORD;
 try{
  process.env.ADMIN_PASSWORD=crypto.randomUUID();
  function check(path,method='GET',admin=false,origin='https://spandan-3d.onrender.com'){
   const res={set(){},status(n){this.code=n;return this},json(){},sendStatus(n){this.code=n}};
   const headers={Origin:origin,Authorization:admin?'Basic '+Buffer.from('admin:'+process.env.ADMIN_PASSWORD).toString('base64'):''};
   access({path,method,query:{public:'1'},get:k=>headers[k]},res,()=>res.code=200);
   return res.code;
  }
  for(const p of ['/api/orders','/api/orders/1','/api/custom-prints','/admin','/telegram-test'])assert.equal(check(p),401);
  assert.equal(check('/api/orders/1/payment','PATCH'),401);
  assert.equal(check('/api/orders/1/status','PATCH',true,'https://example.org'),403);
  assert.equal(check('/api/orders','GET',true),200);
  assert.equal(check('/api/products'),200);
  assert.equal(check('/api/orders','POST'),200);
  delete process.env.ADMIN_PASSWORD;
  assert.equal(check('/admin'),503);
 }finally{if(old)process.env.ADMIN_PASSWORD=old;else delete process.env.ADMIN_PASSWORD}
});
test('server calculates prices and aggregates quantities',()=>{
 const line={id:1,price:1,quantity:2,color:'Blue'};
 const products=[{id:1,name:'Item',price:499,stock:3,colors:['Blue']}];
 assert.equal(priceItems([line],products,1097)[0].price,499);
 assert.throws(()=>priceItems([line],products,998));
 for(const [price,total] of [[999,1098],[999.01,999.01],[1000,1000]]){
    assert.equal(priceItems([{...line,quantity:1}],[{...products[0],price}],total)[0].price,price);
 }
 assert.throws(()=>priceItems([line],products,2));
 assert.throws(()=>priceItems([line,line],products,1996));
 assert.throws(()=>priceItems([{...line,color:'Green'}],products,1097));
});
test('only matching captured INR payments with valid proof can confirm',()=>{
 const row={gateway_order_id:'order_x',total:499};
 const p={id:'pay_x',order_id:'order_x',amount:49900,currency:'INR',status:'captured',captured:true};
 assert.ok(validPayment(row,p));
 for(const change of [{status:'authorized'},{captured:false},{order_id:'order_other'},{amount:1},{currency:'USD'}])assert.ok(!validPayment(row,{...p,...change}));
 const secret=crypto.randomUUID();
 const sig=crypto.createHmac('sha256',secret).update('order_x|pay_x').digest('hex');
 assert.ok(validProof(row,p.id,sig,secret));
 assert.ok(!validProof(row,'pay_other',sig,secret));
});
test('paid order is updated once and sends a private dashboard link with address',async t=>{
 const sent=[];
 const env={...process.env};
 t.after(()=>{for(const k of ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID'])if(env[k])process.env[k]=env[k];else delete process.env[k]});
 process.env.TELEGRAM_BOT_TOKEN='123:dummy';process.env.TELEGRAM_CHAT_ID='456';
 t.mock.method(globalThis,'fetch',async(url,opts)=>{sent.push(JSON.parse(opts.body));return Response.json({ok:true})});
 const row={id:1,order_number:'SP-12345678-aaaa-aaaa',items:[{name:'Product',quantity:1}],gateway_order_id:'order_xyz',total:499,address:'Home'};
 const db={from(){return {update(data){Object.assign(row,data);return this},eq(){return this},is(){return this},not(){return this},select(){return this},maybeSingle(){return {data:row}}}}};
 const p={id:'pay_xyz',order_id:'order_xyz',amount:49900,currency:'INR',status:'captured',captured:true};
 await register.confirm(db,row,p);await register.confirm(db,row,p);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(row.payment_status,'Paid');assert.equal(sent.length,1);assert.ok(row.alert_sent_at);
 assert.ok(sent[0].reply_markup.inline_keyboard[0][0].url.endsWith('/admin?order='+row.order_number));
 assert.match(sent[0].text,/Delivery: Home/);
});

test('checkout close is private, idempotent and cannot cancel processing or captured payments',async t=>{
 const original={...process.env};
 t.after(()=>{for(const k of ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID'])if(original[k])process.env[k]=original[k];else delete process.env[k]});
 process.env.TELEGRAM_BOT_TOKEN='123:dummy';process.env.TELEGRAM_CHAT_ID='456';
 const sent=[];
 t.mock.method(globalThis,'fetch',async(url,opts)=>{sent.push(JSON.parse(opts.body));return Response.json({ok:true})});
 const body={orderId:123,receipt:'SP-12345678-abcd-1234',gatewayOrder:'order_test'};
 const row={id:123,order_number:body.receipt,gateway_order_id:body.gatewayOrder,total:499,items:[{name:'Idol',color:'Blue',quantity:1}],phone:'9999999999',customer_name:'Sample',address:'Private Street',order_status:'Pending',payment_status:'Pending',captured_payment_id:null,alert_claimed_at:null};
 const db={from(){return {filters:[],update(v){this.patch=v;return this},select(){return this},eq(k,v){this.filters.push([k,v]);return this},is(k,v){return this.eq(k,v)},not(){return this},maybeSingle(){
    if(this.filters.some(([k,v])=>row[k]!==v))return {data:null};
    return {data:{...Object.assign(row,this.patch)}};
 }}}};
 const api=async()=>({count:0,items:[]});
 await register.dismiss(db,api,{...body,gatewayOrder:'order_other'});
 for(const status of ['authorized','captured','created','refunded']){
    await register.dismiss(db,async()=>({count:1,items:[{status,order_id:body.gatewayOrder}]}),body);
 }
 assert.equal(row.order_status,'Pending');assert.equal(sent.length,0);
 await Promise.all([register.dismiss(db,api,body),register.dismiss(db,api,body)]);
 assert.equal(sent.length,1);assert.equal(row.order_status,'Cancelled');
 assert.match(sent[0].text,/cancelled.*499/);assert.match(sent[0].text,/Blue/);
 assert.match(sent[0].text,/Customer: Sample\nPhone: 9999999999\nDelivery: Private Street/);
 assert.equal(sent[0].protect_content,true);
 await register.confirm(db,row,{id:'pay_later',amount:49900,currency:'INR',order_id:body.gatewayOrder,status:'captured',captured:true});
 assert.equal(row.order_status,'Confirmed');assert.equal(row.payment_status,'Paid');
 await register.dismiss(db,api,body);assert.equal(row.order_status,'Confirmed');
 await new Promise(resolve=>setImmediate(resolve));assert.equal(sent.length,2);assert.match(sent[1].text,/Paid/);
});

test('COD captures half of the server total and keeps the balance outstanding', async t=>{
 const row={id:9,order_number:'SP-cod',gateway_order_id:'order_cod',payment_method:'COD50',total:499,items:[]};
 const payment={id:'pay_cod',order_id:'order_cod',amount:24950,currency:'INR',status:'captured',captured:true};
 assert.ok(!validPayment({...row,payment_method:'Razorpay'},payment));
 assert.ok(!validPayment(row,{...payment,amount:24949}));
 assert.ok(!validPayment(row,{...payment,amount:49900}));
 assert.ok(validPayment({...row,total:499.01},{...payment,amount:24951}));
 const sent=[];
 t.mock.method(globalThis,'fetch',async(url,opts)=>{sent.push(JSON.parse(opts.body));return Response.json({ok:true})});
 const env={...process.env};
 t.after(()=>{for(const k of ['TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID'])if(env[k])process.env[k]=env[k];else delete process.env[k]});
 process.env.TELEGRAM_BOT_TOKEN='123:dummy';process.env.TELEGRAM_CHAT_ID='456';
 const db={from(){return {update(data){Object.assign(row,data);return this},eq(){return this},is(){return this},not(){return this},select(){return this},maybeSingle(){return {data:row}}}}};
 await register.confirm(db,row,payment);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(row.order_status,'Confirmed');assert.equal(row.payment_status,'Part paid');
 assert.match(sent[0].text,/Advance received ₹249.50 · Collect ₹249.50/);
});
