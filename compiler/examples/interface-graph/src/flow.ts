import {createUser, assignAsset, getAsset} from '@/api';
export async function onboard(name: string, assetId: string) {
  const user = await createUser(name);
  await assignAsset(assetId, user.id);
  return getAsset(assetId);
}
