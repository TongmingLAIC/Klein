import {readFile} from 'node:fs/promises';
export async function configuration() {
 const c=JSON.parse((await readFile(process.env.PLANE_CREDENTIALS_FILE??'.local/plane.json','utf8')).replace(/^\uFEFF/,''));
 if(!c.email||!c.password||!c.workspace)throw Error('PLANE_CREDENTIALS_REQUIRED');
 return {...c,origin:c.origin??'http://127.0.0.1:18118'};
}
export async function openPlane(page) {
 const c=await configuration(),api=page.context().request;
 const csrf=await api.get(c.origin+'/auth/get-csrf-token/',{timeout:60000});if(!csrf.ok())throw Error('LOGIN_CSRF_FAILED');
 const data=await csrf.json();
 const login=await api.post(c.origin+'/auth/sign-in/',{form:{email:c.email,password:c.password,csrfmiddlewaretoken:data.csrf_token??data.csrfToken},headers:{Origin:c.origin,Referer:c.origin+'/'},maxRedirects:0,timeout:60000});
 if(login.status()!==302||login.headers().location?.includes('error'))throw Error('PLANE_LOGIN_FAILED');
 await page.goto(`${c.origin}/${c.workspace}/projects/`,{timeout:60000});
 await page.locator('button[data-ph-element="create_project_header_button"]').waitFor({timeout:60000});
 return c;
}
