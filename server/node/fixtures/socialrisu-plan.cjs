'use strict';
const {generateKeyPairSync, sign, createHash}=require('node:crypto');

function makePlanFixture() {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const encode=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
    const state={nonce:'',calls:[],requests:[],revoked:[],tokens:[],mode:'normal',consent:true};
    const issuer='https://auth.openai.com';
    const signed=claims=>{
        const fields=encode({alg:'RS256',kid:'main'})+'.'+encode(claims);
        return fields+'.'+sign('sha256',Buffer.from(fields),privateKey).toString('base64url');
    };
    function callback(url, client='issued') {
        const q=new URL(url).searchParams;
        state.nonce=q.get('nonce');
        state.challenge=q.get('code_challenge');
        const redirect=new URL(q.get('redirect_uri'));
        redirect.search=new URLSearchParams({code:'returned',client_id:client,state:q.get('state')}).toString();
        return redirect;
    }
    async function fetchImpl(url,opts={}) {
        const {pathname,origin}=new URL(url);
        state.calls.push(pathname);
        if (origin===issuer) {
            if (pathname.endsWith('openid-configuration')) return Response.json({issuer,jwks_uri:issuer+'/jwks'});
            if (pathname==='/jwks') return Response.json({keys:[{kid:'main',...publicKey.export({format:'jwk'})}]});
            if (pathname.endsWith('/oauth/revoke')) {
                state.revoked.push(opts.body.get('token'));
                return new Response('');
            }
            if (pathname.endsWith('/oauth/token')) {
                const a=Object.fromEntries(opts.body);
                state.tokens.push(a.grant_type);
                if (a.grant_type==='refresh_token') return Response.json({access_token:'rotated',refresh_token:'renew-later',expires_in:3600});
                if (!a.code || createHash('sha256').update(a.code_verifier).digest('base64url')!==state.challenge)
                    throw Error('PKCE did not match');
                return Response.json({access_token:'synthetic-secret',refresh_token:'renew-first',expires_in:3600,
                    id_token:signed({iss:issuer,sub:'person-'+a.client_id,aud:a.client_id,email:'tester@example.invalid',
                        nonce:state.nonce,exp:Date.now()/1000+300}),scope:state.consent?'openid chatgpt.tokens.use.direct':'openid'});
            }
        }
        if (url==='https://api.openai.com/v1/models') return Response.json({models:[
            {slug:'sample-a',display_name:'연습 모델 A',visibility:'list'}, {slug:'sample-b',display_name:'연습 모델 B',visibility:'list'},
            {slug:'hidden',visibility:'hidden'}]});
        if (url!=='https://api.openai.com/v1/responses') throw Error('Unexpected destination');
        const body=JSON.parse(opts.body);
        state.requests.push(body);
        if (state.once) {const code=state.once;delete state.once;return Response.json({error:{message:'temporary'}},{status:code});}
        if (state.mode==='drop') throw Error('simulated connection failure');
        if (state.mode==='limit') return Response.json({error:{code:'subscription_sharing_usage_limit_exceeded',message:'Usage limit reached'}},{status:429});
        const text=state.reply?state.reply(body):'답변 완료';
        const events=[{type:'response.output_text.delta',delta:text}];
        if (state.mode!=='lost') events.push({type:'response.completed',
            response:{model:body.model,output:[{type:'message',content:[{text}]}],usage:{input_tokens:20,output_tokens:11,total_tokens:31}}});
        const bytes=Buffer.from(events.map(ev=>'data: '+JSON.stringify(ev)+'\r\n\r\n').join(''));
        return new Response(new ReadableStream({start(c){
            for (let i=0;i<bytes.length;i+=17) c.enqueue(bytes.subarray(i,i+17));
            c.close();
        }}),{headers:{'Content-Type':'text/event-stream','x-request-id':'synthetic-receipt'}});
    }
    return {state,fetchImpl,callback};
}
module.exports={makePlanFixture};
