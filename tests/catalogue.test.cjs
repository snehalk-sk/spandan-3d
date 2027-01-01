const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../js/main.js'), 'utf8');
const loader = source.slice(source.indexOf('function productRequestPath()'), source.indexOf('// SAVE CART'));
const full = 'spandan-products-v3:/api/products?public=1';
function setup(pathname, responses = [], age = 0) {
    const data = Array.from({length: 9}, (_, id) => ({id, published: id !== 1}));
    const ctx = vm.createContext({
        location: {pathname, search:'?id=3'}, URLSearchParams, AbortController,
        sessionStorage: {getItem: key => key === full ? JSON.stringify({time:Date.now()-age, items:data}) : null},
        normalizeProduct: p => p, API_URL:'', products:[], cartCatalogReady:false,
        console:{warn(){}}, reconciled:false, reconcileCart(){ctx.reconciled=true},
        setTimeout(fn, ms){if (ms === 1000) fn()}, clearTimeout(){},
        fetch: async () => {
            const status = responses.shift();
            return {status, ok:status === 200, json:async()=>data};
        }
    });
    vm.runInContext(loader, ctx);
    return ctx;
}
test('full shop cache serves scoped browsing views only', () => {
    const home = setup('/');
    assert.ok(home.restoreProducts());
    assert.equal(home.products.length, 6);
    assert.ok(home.products.every(p=>p.published));
    const detail = setup('/product.html');
    assert.ok(detail.restoreProducts());
    assert.equal(detail.products.length,1);
    assert.equal(detail.products[0].id,3);
    assert.equal(setup('/shop.html', [], 301000).restoreProducts(),false);
});
test('transient failures retry once and reconcile only on fresh success', async()=>{
    const ctx = setup('/cart.html',[500,200]);
    assert.equal(ctx.restoreProducts(),false);
    assert.ok(await ctx.loadProductsFromBackend());
    assert.ok(ctx.reconciled);
    assert.equal(ctx.products.length,8);
});
test('failed checkout refresh never reconciles from old prices or loops', async()=>{
    for (const responses of [[500,503,200],[400,200]]) {
        const ctx=setup('/checkout.html',responses);
        assert.equal(ctx.restoreProducts(),false);
        assert.equal(await ctx.loadProductsFromBackend(),false);
        assert.equal(ctx.reconciled,false);
        assert.deepEqual(responses,[200]);
    }
});

test('a slow or failed shop offers WhatsApp and manual retry',async()=>{
    const ctx = setup('/shop.html',[500,500],301000);
    let status;
    const grid = {before(el){ status=el; }};
    ctx.updateCartBadge = ()=>{};
    ctx.document = {
        querySelector: s=>s.includes('#shopProducts') ? grid : null,
        addEventListener(){}, removeEventListener(){},
        createElement: tag=>({
            tag, children:[], setAttribute(){}, style:{}, addEventListener(){},
            set textContent(value){this.children=[];this.text=value},
            append(child){this.children.push(child)}
        })
    };
    ctx.setTimeout = (fn,ms)=>{
        if(ms===3000 || ms===1000) fn();
        if(ms===3000) assert.match(status.children[0].href,/^https:\/\/wa.me\//);
    };
    await vm.runInContext(source.slice(source.indexOf('async function startWebsite()')),ctx);
    assert.equal(status.children[0].text,'Ask on WhatsApp');
    assert.equal(status.children[1].text,'Retry');
});
