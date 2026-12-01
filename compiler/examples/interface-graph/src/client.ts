import axios from 'axios';
const client = axios.create({ baseURL: '/api', withCredentials: true });
client.interceptors.response.use(response => response.data);
export default client;
