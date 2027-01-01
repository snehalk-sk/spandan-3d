const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const source=file=>require('node:fs').readFileSync(require('node:path').join(__dirname,'../js',file),'utf8');
const main=source('main.js');
for(const direct of [true,false]) test(direct?'Buy Now pays only for selection and preserves cart':'Cart checkout includes all items with free shipping',async()=>{
 let options,submit,receipt,redirect,cleared=false;
 const fields={checkoutForm:{reportValidity:()=>true,addEventListener:(n,f)=>submit=f},payNowBtn:{},orderStatus:{}};
 const amount=direct?59800:149700;
 const context=vm.createContext({
    console,URLSearchParams,location:{search:direct?'?buy=1&qty=1&color=Blue':'',replace:u=>redirect=u},
    products:[{id:1,name:'Idol',price:499,stock:12,colors:['Blue']}],cartCatalogReady:true,
    cartItems:()=>[{id:1,name:'Idol',price:499,qty:3,color:'Blue'}],
    document:{getElementById:id=>fields[id]},FormData:class{get(k){return k==='paymentMethod'?'Razorpay':'Test'}},
    localStorage:{removeItem(){cleared=true}},sessionStorage:{setItem(k,v){receipt=JSON.parse(v)}},
    Razorpay:class{constructor(o){options=o}on(){}open(){}},
    fetch:async(url,opts)=>{
      if(url.endsWith('/api/orders')){
        const data=JSON.parse(opts.body);
        assert.equal(data.shipping,direct?99:0);assert.equal(data.total,amount/100);
        return Response.json({success:true,order:{id:1,orderNumber:'SP-test'}});
      }
      return Response.json({success:true,verified:true,order:{id:'order_test',amount,currency:'INR'}});
    }
 });
 vm.runInContext(main.slice(main.indexOf('function shippingCost'),main.indexOf('function renderCheckout()')),context);
 vm.runInContext(source('checkout-razorpay.js'),context);
 await submit({preventDefault(){},stopImmediatePropagation(){}});
 assert.equal(options.amount,amount);assert.equal(receipt,undefined);
 await options.handler({});
 assert.equal(receipt.total,amount/100);assert.equal(redirect,'order.html#confirmed');assert.equal(cleared,!direct);
});
