import {readFile,writeFile,mkdir,rm,copyFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
const out='cloudflare/dist/';
await rm(out,{recursive:true,force:true});
await mkdir(out+'media',{recursive:true});
const files=async (dir,re)=>(await readdir(dir)).filter(f=>re.test(f)).map(f=>dir+'/'+f);
for(const path of [...await files('.',/\.html$/), ...await files('css',/\.css$/),
    ...await files('js',/\.js$/), ...await files('server/admin',/\.(js|html|css)$/),'images/devotion-hero.webp','file_00000000771081f886f7aafe8f94155b-Photoroom.png']){
    await mkdir(out+path.slice(0,path.lastIndexOf('/')),{recursive:true});
    if(/\.(webp|png)$/.test(path)) {await copyFile(path,out+path);continue}
    let body=(await readFile(path,'utf8')).replaceAll('https://spandan-3d.onrender.com','');
    if(path.endsWith('.html')) body=body.replace(/src="js\/main\.js(?:\?[^"]*)?"/g,'src="js/main.js?v=store-shipping-1"');
    if(path==='js/site-images.js'){
        body=body.replace(/if \(!photo.*continue;/,"if (!photo?.url || !(photo.url.startsWith('/media/') || photo.url.startsWith('/api/media/'))) continue;");
    }
    if(path==='checkout.html'){
        body=body.replace('const API_URL =','const LEGACY_CHECKOUT_URL =').replace('http://localhost:5000','');
    }
    if(path==='js/checkout-razorpay.js'){
        body=body.replace('amount: total,','orderId: spandanOrder.id, amount: total,');
        if(!body.includes('orderId: spandanOrder.id')) throw Error('Verify the checkout contract');
    }
    await writeFile(out+path,body);
}
const {product,hero}=JSON.parse(await readFile('cloudflare/catalogue.json','utf8'));
for (const photo of new Set([product.mainImage,hero.url,...product.galleryImages])) {
    if(!/^\/media\/[a-z0-9-]+\.webp$/.test(photo))throw Error('Invalid asset path');
    await copyFile('cloudflare/photos/'+photo.slice(7),out+photo);
}
const quote=v=>"'"+JSON.stringify(v).replaceAll("'","''")+"'";
const sql=await readFile('cloudflare/schema.sql','utf8');
await writeFile('cloudflare/initial.sql',sql+'\nINSERT OR IGNORE INTO products(id,doc) VALUES ('+Number(product.id)+','+quote(product)+');\nINSERT OR IGNORE INTO settings(slot,doc) VALUES (\'home-hero\','+quote(hero)+');\n');
console.log('Built static site and initial D1 import');
// D1 batch runs the initial import atomically, once per database.
const statements=sql.trim().split(/\n(?=CREATE )/);
statements.push("INSERT INTO products(id,doc) VALUES(?,?)","INSERT INTO settings(slot,doc) VALUES(?,?)","INSERT INTO setup(version) VALUES(1)");
await writeFile('cloudflare/generated.mjs','export default '+JSON.stringify({statements,product,hero})+';\n');
