module.exports = String.raw`<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SocialRisu Connect</title>
<style nonce="__NONCE__">
:root{color-scheme:light dark;--ink:#132439;--sub:#58697a;--canvas:#f1f5fa;--bg:#fff;--edge:#d6e0eb;--blue:#244dbe;--tint:#edf3ff;--muted:#f6f8fb;--danger:#b62942}
@media(prefers-color-scheme:dark){:root{--ink:#e4ecfc;--sub:#9eadc5;--canvas:#0a1220;--bg:#131f31;--edge:#2f3d54;--blue:#a7c2ff;--tint:#1d3256;--muted:#1b293f;--danger:#ffa1a7}}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);background:var(--canvas);font:15px/1.6 "Malgun Gothic",system-ui,sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main{max-width:650px;width:calc(100% - 32px);margin:6vh auto}
header,.row,footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{margin-bottom:22px}
.logo{font-size:18px;font-weight:bold;display:grid;place-items:center;border-radius:12px;background:#345bea;color:white;width:39px;height:39px}
h1,h2{margin:0;letter-spacing:-.03em;font-size:21px;line-height:1.35}
h2{font-size:18px}
section{padding:23px;margin:14px 0;background:var(--bg);border-radius:19px;border:1px solid var(--edge)}
p,small{color:var(--sub)}p{margin:8px 0 15px}
button,input{border:1px solid var(--edge);font:inherit;border-radius:10px;background:var(--muted);color:inherit;padding:9px 13px}
button,.link{cursor:pointer;font-weight:600;font-size:14px;min-height:41px}
button:hover{border-color:var(--blue)}
button:disabled{cursor:default;opacity:.6}
.primary{color:white;background:#2953cd;border-color:transparent}
.login{color:white;background:#101520;border:1px solid #374354}
.link{color:var(--blue);border:0;background:none;padding:8px 0}
a{color:var(--blue);text-decoration:underline;text-underline-offset:3px}
.mark{font-size:14px;margin-left:auto;font-weight:600}
.step{display:inline-flex;justify-content:center;align-items:center;font-size:14px;width:27px;height:27px;border-radius:9px;color:var(--blue);background:var(--tint);margin-right:10px}
.account{display:flex;flex-wrap:wrap;align-items:center;gap:10px;border-top:1px solid var(--edge);padding:13px 0}
.grow{min-width:0;flex:1 1 170px}
small{display:block}
.connected{color:var(--blue);font-weight:600}
#notice{padding:0 2px;color:var(--blue);margin-top:12px}
#error{color:var(--danger);margin-top:8px}
:empty{margin:0}
[hidden]{display:none!important}
footer{justify-content:space-between;padding:0 3px}
#code{max-width:100%;width:100%;margin-top:10px}
@media(max-width:480px){main{margin:21px auto}section{padding:16px}h1{font-size:18px}.mark{font-size:13px}}
</style>
</head>
<body>
<main>
<header><span class="logo">S</span><h1>SocialRisu Connect</h1><a class="mark" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">사용량 관리 ↗</a></header>
<section>
<h2><span class="step">1</span>ChatGPT 로그인</h2>
<p>SocialRisu에서 쓸 계정으로 로그인하고 ChatGPT 플랜 사용을 승인해 주세요.</p>
<div id="accounts"></div>
<div class="row" id="signIn"><button id="add" class="login">ChatGPT로 계속하기</button><button id="refresh">새로고침</button></div>
<div id="waiting" hidden>브라우저에서 로그인을 마치면 이곳에 연결돼요.
<div class="row"><a id="again" target="_blank" rel="noreferrer">로그인 다시 열기 ↗</a><button id="cancel">취소</button></div></div>
<div id="error" role="alert"></div>
</section>
<section>
<h2><span class="step">2</span>SocialRisu에 연결</h2>
<p><b>이 봇 분석</b>에서 모델을 <b>ChatGPT 플랜</b>으로 고르거나, <b>설정 → LLM 연결 → ChatGPT 플랜</b>을 여세요. <b>이 PC</b>를 고르고 코드를 붙여 넣으세요.</p>
<div class="row"><button class="primary" id="copy">연결 코드 복사</button><button id="rotate" class="link">기존 연결 해제 및 코드 교체</button></div>
<input hidden readonly type="password" autocomplete="off" id="code" aria-label="수동 복사용 연결 코드">
<div role="status" id="notice"></div>
</section>
<footer><small>실행 중인 이 PC에서 연결해요.</small><button class="link" id="quit">연결 프로그램 종료</button></footer>
</main>
<script nonce="__NONCE__">
const el=id=>document.getElementById(id);
let attempt,version=0;
async function send(action,body={}){
  const res=await fetch('/admin',{method:'POST',headers:{'Content-Type':'application/json','X-SocialRisu':'connect'},body:JSON.stringify({action,...body})});
  const result=await res.json();
  if(!res.ok)throw new Error(result.error || 'HTTP '+res.status);
  return result;
}
function report(error){el('error').textContent=error.message;}
function bind(element,fn){
  element.onclick=async()=>{
    el('error').textContent=el('notice').textContent='';
    element.disabled=true;
    try{await fn();}catch(e){report(e);}finally{element.disabled=false;}
  };
}
function button(text,fn){const b=document.createElement('button');b.textContent=text;bind(b,fn);return b;}
async function refresh(){
  const token=++version;
  const {accounts}=await send('accounts');
  if(token!==version)return;
  el('accounts').replaceChildren();
  for(const a of accounts){
    const item=document.createElement('div'),name=document.createElement('div'),status=document.createElement('small');
    item.className='account';
    name.className='grow';
    name.textContent=(a.email || 'ChatGPT')+' · '+a.id.slice(0,8);
    status.textContent=a.sharing?'ChatGPT 플랜 사용 중':a.connected?'플랜 승인 필요':'로그아웃됨';
    if(a.sharing)status.className='connected';
    name.append(status);item.append(name);
    item.append(button(a.connected && !a.sharing?'플랜 사용 승인':'다시 로그인',()=>login(a.id)));
    if(a.connected)item.append(button('로그아웃',async()=>{
       const result=await send('disconnect',{id:a.id});
       await refresh();
       if(!result.revoked)el('error').textContent='이 PC에서 로그아웃했어요. ChatGPT 설정에서 연결 해제를 확인해 주세요.';
    }));
    el('accounts').append(item);
  }
  el('add').textContent=accounts.length?'계정 추가':'ChatGPT로 계속하기';
  el('copy').disabled=!accounts.some(a=>a.sharing);
}
async function login(id){
  const popup=window.open('about:blank','_blank');
  if(popup)popup.opener=null;
  el('accounts').hidden=el('signIn').hidden=true;
  try{
    const start=await send('login',{id});
    attempt=start.attempt;
    el('again').href=start.url;
    el('waiting').hidden=false;
    if(popup && !popup.closed)popup.location.replace(start.url);
    const result=await send('wait',{attempt});
    if(result.account.sharing)el('notice').textContent='ChatGPT 플랜이 연결됐어요. 이제 연결 코드를 복사해 주세요.';
    await refresh();
  }catch(e){if(attempt!==null)throw e;}
  finally{
    popup?.close();
    el('again').removeAttribute('href');
    el('accounts').hidden=el('signIn').hidden=false;
    el('waiting').hidden=true;
    attempt=undefined;
  }
}
bind(el('cancel'),async()=>{const id=attempt;attempt=null;await send('cancel',{attempt:id});});
bind(el('refresh'),refresh);bind(el('add'),()=>login());
bind(el('copy'),async()=>{
  const {code}=await send('pair');
  try{
    await navigator.clipboard.writeText(code);
    el('notice').textContent='복사했어요. SocialRisu의 PC 연결 코드 칸에 붙여 넣으세요.';
  }catch{
    const input=el('code');input.hidden=false;input.value=code;
    input.focus();input.select();
    el('notice').textContent='선택한 연결 코드를 복사해 주세요.';
    input.onblur=()=>{input.value='';input.hidden=true;};
  }
});
bind(el('rotate'),async()=>{
  await send('rotate');
  el('code').value='';el('code').hidden=true;
  el('notice').textContent='연결을 해제했어요. 새 코드를 복사해 다시 연결할 수 있어요.';
});
bind(el('quit'),async()=>{await send('quit');document.querySelector('main').textContent='연결 프로그램을 종료했어요.';});
refresh().catch(report);
</script>
</body>
</html>`;
