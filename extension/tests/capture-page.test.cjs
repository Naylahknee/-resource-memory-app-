const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../background.js'),'utf8');
const popup = fs.readFileSync(path.join(__dirname,'../popup.html'),'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname,'../manifest.json'),'utf8'));
const url='https://example.com/design?page=2';
const sender={id:'fake',url:'chrome-extension://fake/popup.html'};
function fixture() {
  const data = {apiBase:'https://nany.example',token:'fictional-token',excludedDomains:['mail.example']};
  let active={id:17,url,title:'Fictional example',windowId:1,groupId:-1};
  let resources=[],calls=[],listener,fail=0,changed=false,changedAccount=false,invalidAck=false;
  const chrome={storage:{local:{get:async()=>structuredClone(data)}},tabs:{query:async q=>[structuredClone(active)],remove:async()=>{}},runtime:{id:'fake',getURL:p=>'chrome-extension://fake/'+p,onMessage:{addListener:fn=>{listener=fn}}}};
  const fetch=async (raw,init)=>{
    calls.push({raw,method:init.method||'GET',headers:init.headers,body:init.body?JSON.parse(init.body):null,redirect:init.redirect});
    const endpoint=new URL(raw).pathname;
    if(fail) return {ok:false,status:fail,json:async()=>({})};
    if(endpoint==='/resources'){
      if(changed)active={...active,url:'https://example.org'};
      if(changedAccount)data.token='different-token';
      return {ok:true,status:200,json:async()=>({resources:structuredClone(resources)})};
    }
    if(endpoint.startsWith('/resources/')&&init.method==='PUT'){
      if(invalidAck)return {ok:true,status:200,json:async()=>({ok:false})};
      resources.push(JSON.parse(init.body).data);return {ok:true,status:200,json:async()=>({ok:true})};
    }
    if(endpoint==='/analyze-session')return {ok:true,status:200,json:async()=>({title:'Example',groups:[{title:'Example',tabs:[{title:active.title,url:active.url}]}]})};
    throw Error('Unexpected route '+endpoint);
  };
  vm.runInNewContext(source,{chrome,fetch,URL,crypto:require('node:crypto').webcrypto,TextEncoder,Date,console});
  const send=(message,who=sender)=>new Promise(resolve=>listener(message,who,resolve));
  const message={type:'capture-page',url,tabId:17,topic:'Design',note:'Interesting type'};
  return {send,message,data,calls,resources,setActive:v=>{active={...active,...v}},fail:n=>{fail=n},change:()=>{changed=true},accountChange:()=>{changedAccount=true},invalidAck:()=>{invalidAck=true}};
}
test('capture writes URL, category/topic and note to the existing authenticated resource API',async()=>{
  const f=fixture();assert.equal((await f.send({type:'page-capture-info'})).page.url,url);
  const r=await f.send(f.message);assert.equal(r.ok,true);assert.equal(r.topic,'Design');assert.equal(f.resources.length,1);
  const saved=f.resources[0];assert.equal(saved.url,url);assert.equal(saved.title,'Fictional example');assert.deepEqual(saved.topics,['Design']);assert.equal(saved.whyUseful,'Interesting type');assert.equal(saved.type,'website');assert.equal(saved.status,'saved');assert.match(saved.savedAt,/T/);
  assert.equal(f.calls.length,2);assert.equal(f.calls[1].raw,'https://nany.example/resources/'+saved.id);assert.equal(f.calls[1].headers.authorization,'Bearer fictional-token');assert.equal(f.calls[1].redirect,'error');
  assert(!f.calls.some(c=>c.raw.includes('analyze')));
});
test('retry and case variant do not create another record or overwrite note',async()=>{
  const f=fixture();await f.send(f.message);const second=await f.send({...f.message,topic:'design',note:'Do not overwrite'});
  assert.equal(second.duplicate,true);assert.equal(f.resources.length,1);assert.equal(f.resources[0].whyUseful,'Interesting type');assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);
});
test('existing app topic and custom category use the same topic schema; separate categories remain distinct',async()=>{
  const f=fixture();f.resources.push({id:'old',url:'https://example.org',topics:['Architecture'],status:'saved'});
  const list=await f.send({type:'list-sessions'});assert(list.topics.includes('Architecture'));
  await f.send({...f.message,topic:'architecture'});await f.send({...f.message,topic:'Design'});assert.equal(f.resources.length,3);assert.equal(f.resources[1].topics[0],'Architecture');
});
test('exclusions, credentials, restricted schemes, incognito and untrusted sender are denied',async()=>{
  const f=fixture();for(const value of ['https://mail.example/inbox','chrome://settings','https://example.com/?access_token=private','https://user:secret@example.com/','file:///path']){f.setActive({url:value});assert.equal((await f.send({type:'page-capture-info'})).ok,false)}
  f.setActive({url,incognito:true});assert.equal((await f.send(f.message)).ok,false);
  f.setActive({incognito:false});assert.equal((await f.send(f.message,{id:'foreign',url:'https://example.com'})).ok,false);assert.equal(f.calls.length,0);
});
test('no signed-in account, insecure server, or stale tab means no writes',async()=>{
  for (const mutate of [f=>{f.data.token=''}, f=>{f.data.apiBase='http://nany.example'}, f=>f.setActive({url:'https://example.org'})]){
    const f=fixture();mutate(f);assert.equal((await f.send(f.message)).ok,false);assert.equal(f.resources.length,0);assert.equal(f.calls.length,0);
  }
});
test('account or active page switching while loading the library prevents write',async()=>{
  for(const mutate of [f=>f.change(),f=>f.accountChange()]){const f=fixture();mutate(f);assert.equal((await f.send(f.message)).ok,false);assert.equal(f.resources.length,0);assert.equal(f.calls.length,1)}
});
test('server error or missing success acknowledgement cannot be reported as saved',async()=>{
  for(const status of [401,500]){const f=fixture();f.fail(status);const r=await f.send(f.message);assert.equal(r.ok,false);assert.equal(f.resources.length,0)}
  const f=fixture();f.invalidAck();assert.equal((await f.send(f.message)).ok,false);
});
test('legacy session save and restore list remain supported',async()=>{
  const f=fixture();let r=await f.send({type:'capture-session',windowOnly:true});assert.equal(r.ok,true);assert.equal(f.resources[0].type,'session');
  r=await f.send({type:'list-sessions'});assert.equal(r.ok,true);assert.equal(r.sessions[0].groups[0].tabs[0].url,url);
});
test('existing extension permissions stay unchanged and popup retains the original actions',()=>{
  assert.deepEqual(manifest.permissions,['tabs','storage']);
  for(const id of ['all','window','closeTabs','keepTabs','settings','sessionsList','captureTopics','captureNote','customTopicForm']) assert(popup.includes('id="'+id+'"'));
});
