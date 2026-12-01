import client from '@/client';
export async function createUser(name: string) {
  return client.post('/users', { name });
}
export async function assignAsset(assetId: string, userId: string) {
  return client.post(`/assets/${assetId}/assign`, { user_id: userId });
}
export async function getAsset(assetId: string) {
  return client.get(`/assets/${assetId}`);
}
