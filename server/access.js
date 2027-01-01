const {createHash,timingSafeEqual}=require('node:crypto');
const origin='https://spandan-3d.onrender.com';
const digest=value=>createHash('sha256').update(value).digest();
function access(req,res,next){
    const path=req.path;
    const read=['GET','HEAD'].includes(req.method);
    const publicRead=read&&['/','/api/site-images','/api/razorpay/config'].includes(path);
    const publicWrite=req.method==='POST'&&['/api/track','/api/orders','/api/razorpay/create-order','/api/razorpay/verify','/api/razorpay/dismiss'].includes(path);
    const password=process.env.ADMIN_PASSWORD;
    const configured=password?.length>=16;
    req.storeAdmin=!!configured&&timingSafeEqual(digest(req.get('Authorization')||''),digest('Basic '+Buffer.from('admin:'+password).toString('base64')));
    res.set('X-Content-Type-Options','nosniff');
    res.set('Referrer-Policy',path==='/telegram-test'?'same-origin':'no-referrer');
    if(publicRead||publicWrite||path.startsWith('/uploads/products/')&&read)return next();
    if(read&&path==='/api/products'&&req.query.public==='1')return next();
    res.set('Cache-Control','private, no-store');
    res.set('X-Frame-Options','DENY');
    if(!configured)return res.status(503).json({message:'Set ADMIN_PASSWORD in Render (16 or more characters).'});
    if(!req.storeAdmin){
        if(read&&(path==='/admin'||path==='/telegram-test'||path.startsWith('/server/admin/')||req.get('Referer')?.startsWith(origin+'/server/admin/')))res.set('WWW-Authenticate','Basic realm="Spandan"');
        return res.status(401).json({message:'Admin sign-in required'});
    }
    if(!read&&req.get('Origin')!==origin){
        // A privacy setting can suppress Origin on a same-origin form submission.
        const localTest=path==='/telegram-test' && req.method==='POST' &&
            req.get('Sec-Fetch-Site')==='same-origin' &&
            (!req.get('Origin')||req.get('Origin')==='null');
        if(!localTest)return res.sendStatus(403);
    }
    if(path.startsWith('/uploads/'))res.set('Content-Disposition','attachment');
    return next();
}
module.exports=access;
