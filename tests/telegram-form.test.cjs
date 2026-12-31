const test=require('node:test');
const assert=require('node:assert/strict');
const access=require('../server/access');
test('only a signed-in, same-origin Telegram form can submit with a suppressed Origin',()=>{
    const old=process.env.ADMIN_PASSWORD;
    process.env.ADMIN_PASSWORD=crypto.randomUUID();
    try {
        function submit(site,origin,signed=true,path='/telegram-test'){
            const headers={'Sec-Fetch-Site':site,Origin:origin};
            if(signed)headers.Authorization='Basic '+Buffer.from('admin:'+process.env.ADMIN_PASSWORD).toString('base64');
            let code;
            const res={set(){},status(n){code=n;return this},json(){},sendStatus(n){code=n}};
            access({path,method:'POST',get:key=>headers[key]},res,()=>code=200);
            return code;
        }
        assert.equal(submit('same-origin','null'),200);
        assert.equal(submit('same-origin',undefined),200);
        assert.equal(submit('same-origin','null',false),401);
        assert.equal(submit('cross-site','null'),403);
        assert.equal(submit(undefined,undefined),403);
        assert.equal(submit('same-origin','https://example.org'),403);
        assert.equal(submit('same-origin','null',true,'/api/products'),403);
    } finally {
        if(old===undefined)delete process.env.ADMIN_PASSWORD;
        else process.env.ADMIN_PASSWORD=old;
    }
});
