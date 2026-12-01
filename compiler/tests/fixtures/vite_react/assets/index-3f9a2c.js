const api=axios.create({baseURL:"/api"});
const router=createBrowserRouter([{path:"/",element:jsx(Dashboard,{})},{path:"/projects",lazy:()=>import("./pages/ProjectList")},{path:"/projects/new",lazy:()=>import("./pages/ProjectCreate")},{path:"/projects/:id",lazy:()=>import("./pages/ProjectDetail"),children:[{path:"settings",element:jsx(ProjectSettings,{})}]}]);
async function a(e){return(await api.get(`/projects/${e}/tasks`,{params:{page:1,size:20}})).data}
async function s(e){return api.post("/projects",{name:e.name,description:e.description,visibility:e.visibility})}
async function c(e,t){return api.patch(`/projects/${e}`,{status:t})}
fetch("/api/users/me");
//# sourceMappingURL=index-3f9a2c.js.map
