import axios from 'axios';
const client = axios.create({ baseURL: '/api' });
export async function assign(assetId: string, userId: string) {
  const response = await client.post(`/assets/${assetId}/assign`, { user_id: userId });
  return response.data;
}
