const router=createRouter({history:createWebHistory(),routes:[{path:"/",name:"Home",component:HomeView},{path:"/orders",name:"OrderList",component:OrderList},{path:"/orders/:id",name:"OrderDetail",component:OrderDetail},{path:"/orders/:id/edit",name:"OrderEdit",component:OrderEdit}]});
const http=axios.create({baseURL:"/api"});
http.put(`/orders/${id}`,{status,note});
http.get("/orders",{params:{page,keyword}});
fetch("/api/reports/export?format=csv");
